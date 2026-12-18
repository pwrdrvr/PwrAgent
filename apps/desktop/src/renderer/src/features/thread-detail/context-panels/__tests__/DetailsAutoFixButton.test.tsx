import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  DEFAULT_PROJECT_FORGE_AUTOMATION,
  type ProjectForgeAutomation,
} from "@pwragent/shared/project-forge-automation";
import { DetailsAutoFixButton, type DetailsAutoFixSettings } from "../DetailsAutoFixButton";

/**
 * The Details PR row's Auto-fix control reads `deriveThreadAutoFix`, as the
 * composer's PR button does. These rules came over from the composer's tests.
 */

const REPAIR_TOOLTIP =
  "Auto-fix PR — starts a repair turn when a new push fails CI or hits a merge conflict. To hear about a pass or a re-run, ask the agent to watch CI.";

const pr = (number: number, lifecycleState?: PrSummary["lifecycleState"]): PrSummary => ({
  provider: "github.com",
  number,
  org: "pwrdrvr",
  repo: "PwrAgent",
  state: "passing",
  ...(lifecycleState ? { lifecycleState } : {}),
  url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
});

function gitThread(patch: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id: "thread-1",
    title: "Fix CI",
    titleSource: "explicit",
    source: "codex",
    gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
    linkedDirectories: [{ id: "directory-1", kind: "local", label: "PwrAgent", path: "/repo/PwrAgent" }],
    inbox: { inInbox: false },
    prAutoDispatchEnabled: true,
    prs: [pr(1128)],
    ...patch,
  };
}

function project(
  forgeAutomation?: ProjectForgeAutomation,
  path = "/repo/PwrAgent",
  label = "PwrAgent",
): NavigationDirectorySummary {
  return {
    key: `directory:${path}`,
    kind: "directory",
    label,
    path,
    threadKeys: ["codex:thread-1"],
    needsAttentionCount: 0,
    ...(forgeAutomation ? { forgeAutomation } : {}),
  };
}

function renderButton(thread: NavigationThreadSummary, settings: DetailsAutoFixSettings = {}) {
  return render(<DetailsAutoFixButton thread={thread} settings={settings} />);
}

function trigger(): HTMLElement {
  return screen.getByRole("button", { name: "Pull request automation" });
}

/** Opens the menu, reads whether Auto-fix can change, and closes it again. */
function autoFixMenuItemDisabled(): string | null {
  fireEvent.click(trigger());
  const value = screen.getByRole("menuitemcheckbox", { name: /Auto-fix PR/ }).getAttribute("aria-disabled");
  fireEvent.click(trigger());
  return value;
}

describe("DetailsAutoFixButton", () => {
  it("persists the toggle, names its state in words, and shows the global gates", async () => {
    const onSetThreadPrAutoDispatch = vi.fn(async () => undefined);
    const thread = gitThread();
    const { rerender } = renderButton(thread, { backgroundPrPollingEnabled: true, onSetThreadPrAutoDispatch });

    expect(trigger()).toHaveClass("is-active");
    expect(trigger()).toHaveTextContent("Auto-fix");
    expect(trigger()).toHaveAttribute("data-tooltip", REPAIR_TOOLTIP);
    expect(trigger()).not.toHaveAttribute("aria-description");
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Auto-fix PR/ }));
    await waitFor(() => expect(onSetThreadPrAutoDispatch).toHaveBeenCalledWith(false));

    rerender(
      <DetailsAutoFixButton
        thread={{ ...thread, prAutoDispatchEnabled: false }}
        settings={{ onSetThreadPrAutoDispatch }}
      />,
    );
    expect(trigger()).not.toHaveClass("is-active");
    expect(trigger()).toHaveTextContent("Auto-fix off");

    rerender(
      <DetailsAutoFixButton
        thread={thread}
        settings={{ backgroundPrPollingEnabled: false, onSetThreadPrAutoDispatch }}
      />,
    );
    expect(autoFixMenuItemDisabled()).toBe("true");
    expect(trigger()).toHaveClass("is-active");
    expect(trigger()).toHaveAttribute("data-tooltip", expect.stringContaining("paused"));
    expect(trigger()).not.toHaveAttribute("aria-description");

    rerender(
      <DetailsAutoFixButton
        thread={thread}
        settings={{ backgroundPrPollingEnabled: true, prAutoDispatchAllowed: false, onSetThreadPrAutoDispatch }}
      />,
    );
    expect(autoFixMenuItemDisabled()).toBe("true");
    expect(trigger()).toHaveAttribute("data-tooltip", expect.stringContaining("globally"));
  });

  it("renders nothing when the thread is not backed by a Git repository", () => {
    const { container, rerender } = renderButton(gitThread({
      gitOriginUrl: undefined,
      linkedDirectories: [],
      projectKey: "/projects/scratch",
      prs: undefined,
    }));
    expect(container).toBeEmptyDOMElement();

    // A fallback local directory without Git evidence.
    rerender(
      <DetailsAutoFixButton
        thread={gitThread({
          gitOriginUrl: undefined,
          linkedDirectories: [{ id: "directory-1", kind: "local", label: "Scratch", path: "/projects/scratch" }],
          prs: undefined,
        })}
        settings={{}}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows when main resolved the primary repository for a worktree", () => {
    renderButton(gitThread({
      gitOriginUrl: undefined,
      primaryGitRepository: "github.com/pwrdrvr/pwragent",
      linkedDirectories: [{
        id: "directory-1",
        kind: "worktree",
        label: "PwrAgent",
        path: "/repo/PwrAgent",
        worktreePath: "/repo/.worktrees/fix-ci",
      }],
    }));
    expect(trigger()).toHaveAttribute("data-tooltip", REPAIR_TOOLTIP);
  });

  it("mutes itself once every linked PR merged or closed, and keeps the thread's value", () => {
    const onSetThreadPrAutoDispatch = vi.fn(async () => undefined);
    const { rerender } = renderButton(
      gitThread({ prs: [pr(3100, "closed"), pr(3204, "merged")] }),
      { onSetThreadPrAutoDispatch },
    );
    const idle = "Auto-fix PR is on, but #3204 merged. It starts again when an open PR is linked.";
    expect(trigger()).toHaveClass("is-active", "is-idle");
    expect(trigger()).toHaveAttribute("data-tooltip", idle);
    expect(trigger()).toHaveAttribute("aria-description", idle);
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Auto-fix PR/ }));
    expect(onSetThreadPrAutoDispatch).toHaveBeenCalledWith(false);

    // One open PR is enough for Auto-fix to have work.
    rerender(
      <DetailsAutoFixButton
        thread={gitThread({ prs: [pr(3204, "merged"), pr(3210, "open")] })}
        settings={{ onSetThreadPrAutoDispatch }}
      />,
    );
    expect(trigger()).not.toHaveClass("is-idle");
    expect(trigger()).not.toHaveAttribute("aria-description");

    // Off, there is nothing to mute.
    rerender(
      <DetailsAutoFixButton
        thread={gitThread({ prAutoDispatchEnabled: false, prs: [pr(3204, "merged")] })}
        settings={{ onSetThreadPrAutoDispatch }}
      />,
    );
    expect(trigger()).not.toHaveClass("is-idle");
    expect(trigger()).toHaveAttribute("data-tooltip", REPAIR_TOOLTIP);
  });

  it("follows its project's Forge Automation without changing the thread's value", () => {
    const onSetThreadPrAutoDispatch = vi.fn(async () => undefined);
    const thread = gitThread({
      gitOriginUrl: "git@github.com:openclaw/openclaw.git",
      linkedDirectories: [{ id: "directory-1", kind: "local", label: "openclaw", path: "/repo/openclaw" }],
    });
    const paused = project({ ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 1_000 }, "/repo/openclaw", "openclaw");
    const pausedTooltip =
      "Auto-fix is paused for openclaw. This thread's own setting returns on resume. Change it from the project menu: Forge Automation…";
    const { rerender } = renderButton(thread, { directories: [paused], onSetThreadPrAutoDispatch });
    expect(trigger()).toHaveClass("is-project-overridden", "is-active");
    expect(trigger()).toHaveAttribute("data-tooltip", pausedTooltip);
    expect(trigger()).toHaveAttribute("aria-description", pausedTooltip);
    expect(onSetThreadPrAutoDispatch).not.toHaveBeenCalled();

    // A tool-managed worktree files under the project with its name, as the
    // sidebar files it.
    const worktreePath = "/Users/fixture/.pwragent/worktrees/mabc123/openclaw";
    rerender(
      <DetailsAutoFixButton
        thread={{ ...thread, linkedDirectories: [{ id: worktreePath, kind: "local", label: "openclaw", path: worktreePath }] }}
        settings={{ directories: [paused], onSetThreadPrAutoDispatch }}
      />,
    );
    expect(trigger()).toHaveClass("is-project-overridden");

    // An ended PR does not outrank the project's pause.
    rerender(
      <DetailsAutoFixButton
        thread={{ ...thread, prs: [pr(3204, "merged")] }}
        settings={{ directories: [paused], onSetThreadPrAutoDispatch }}
      />,
    );
    expect(trigger()).toHaveClass("is-project-overridden");
    expect(trigger()).not.toHaveClass("is-idle");
    expect(trigger()).toHaveAttribute("data-tooltip", pausedTooltip);

    // Without polling the global gate speaks, and the project mutes nothing.
    rerender(
      <DetailsAutoFixButton
        thread={thread}
        settings={{ backgroundPrPollingEnabled: false, directories: [paused], onSetThreadPrAutoDispatch }}
      />,
    );
    expect(trigger()).not.toHaveClass("is-project-overridden");
    expect(trigger()).toHaveAttribute("data-tooltip", expect.stringContaining("paused — turn on background PR polling"));

    // A narrower project explains itself but does not mute the control.
    rerender(
      <DetailsAutoFixButton
        thread={thread}
        settings={{
          directories: [project({ ...DEFAULT_PROJECT_FORGE_AUTOMATION, autoFixMergeConflicts: false }, "/repo/openclaw", "openclaw")],
          onSetThreadPrAutoDispatch,
        }}
      />,
    );
    expect(trigger()).not.toHaveClass("is-project-overridden");
    expect(trigger()).toHaveAttribute("data-tooltip", "Auto-fix skips merge conflicts in openclaw.");
    expect(trigger()).toHaveAttribute("aria-description", "Auto-fix skips merge conflicts in openclaw.");

    rerender(
      <DetailsAutoFixButton
        thread={thread}
        settings={{ directories: [project(undefined, "/repo/openclaw", "openclaw")], onSetThreadPrAutoDispatch }}
      />,
    );
    // Its only PR is in another repository, so nothing here is repaired yet.
    expect(trigger()).toHaveAttribute(
      "data-tooltip",
      "Auto-fix PR — starts when a PR for this workspace is linked",
    );
    expect(trigger()).not.toHaveAttribute("aria-description");
  });

  it("leaves a peer's thread to its owner's projects", () => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    renderButton(
      gitThread({ federation: { instanceLabel: "Owner", ref: { backend: "codex", threadId: "thread-1", target } } }),
      { directories: [project({ ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 1_000 })] },
    );
    expect(trigger()).not.toHaveClass("is-project-overridden");
    expect(trigger()).toHaveAttribute("data-tooltip", REPAIR_TOOLTIP);
  });
});
