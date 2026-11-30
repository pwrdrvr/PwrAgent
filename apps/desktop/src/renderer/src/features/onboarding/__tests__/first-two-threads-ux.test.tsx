import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo, type ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  NavigationDirectorySummary,
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { Composer as ProductionComposer } from "../../composer/Composer";
import { DayOneLaunchpadHero } from "../../thread-detail/DayOneLaunchpadHero";
import { SecondThreadWorktreePrompt } from "../../thread-detail/SecondThreadWorktreePrompt";

function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: props.desktopApi?.getNavigationQueryPage
      ?? (async (request) => navigationQueryFixture(request, props)),
  }), [props.desktopApi, props.directories, props.threads]);
  return <ProductionComposer {...props} desktopApi={desktopApi} />;
}

function backendSummary(): BackendSummary {
  return {
    kind: "codex",
    label: "OpenAI",
    available: true,
    methods: ["thread/start", "turn/start"],
    capabilities: {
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
    },
    executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
    launchpadOptions: {
      models: [{ id: "gpt-5.4", label: "GPT-5.4", supportsReasoning: true }],
      reasoningEfforts: ["low", "medium", "high"],
    },
  };
}

const repoDirectory: NavigationDirectorySummary = {
  key: "directory:/repo/demo",
  kind: "directory",
  label: "Demo",
  path: "/repo/demo",
  threadKeys: [],
  needsAttentionCount: 0,
  gitStatus: {
    currentBranch: "main",
    defaultBranch: "main",
    branches: ["main", "feat/ux"],
    worktreeCreationAvailable: true,
  },
};

const repoLaunchpad: NavigationLaunchpadDraft = {
  directoryKey: repoDirectory.key,
  directoryKind: "directory",
  directoryLabel: repoDirectory.label,
  directoryPath: repoDirectory.path,
  backend: "codex",
  executionMode: "default",
  prompt: "",
  workMode: "local",
  createdAt: 1,
  updatedAt: 1,
};

beforeAll(() => {
  const emptyRect = {
    bottom: 0,
    height: 0,
    left: 0,
    right: 0,
    toJSON: () => ({}),
    top: 0,
    width: 0,
    x: 0,
    y: 0,
  } as DOMRect;
  const textPrototype = Text.prototype as Text & {
    getClientRects?: () => DOMRect[];
    getBoundingClientRect?: () => DOMRect;
  };
  textPrototype.getClientRects ??= () => [];
  textPrototype.getBoundingClientRect ??= () => emptyRect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => emptyRect;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("first-two-threads launchpad UX", () => {
  it("renders DayOneLaunchpadHero with Open a project folder and Try in a scratch thread actions", () => {
    const onOpenProjectFolder = vi.fn();
    const onTryScratchThread = vi.fn();
    render(
      <DayOneLaunchpadHero
        onOpenProjectFolder={onOpenProjectFolder}
        onTryScratchThread={onTryScratchThread}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open a project folder" }));
    expect(onOpenProjectFolder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Try in a scratch thread" }));
    expect(onTryScratchThread).toHaveBeenCalledTimes(1);
  });

  it("renders SecondThreadWorktreePrompt and handles Start in new worktree and dismiss", () => {
    const onStartNewWorktree = vi.fn();
    const onDismiss = vi.fn();
    render(
      <SecondThreadWorktreePrompt
        projectLabel="Demo"
        onStartNewWorktree={onStartNewWorktree}
        onDismiss={onDismiss}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Start in new worktree" }));
    expect(onStartNewWorktree).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss new worktree suggestion" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("exposes visible Project and Local / New worktree controls on launchpads while keeping ComposerWhere on existing threads", () => {
    const onUpdateLaunchpad = vi.fn(async () => undefined);
    const { rerender } = render(
      <Composer
        backends={[backendSummary()]}
        directory={repoDirectory}
        directories={[repoDirectory]}
        disabled={false}
        launchpad={repoLaunchpad}
        onMaterializeLaunchpad={async () => undefined}
        onSelectDirectoryFromPicker={() => undefined}
        onUpdateLaunchpad={onUpdateLaunchpad}
        skills={[]}
      />,
    );

    const workspaceBar = screen.getByRole("group", { name: "New thread workspace" });
    expect(within(workspaceBar).getByRole("button", { name: "Project: Demo" })).toBeInTheDocument();
    const localBtn = within(workspaceBar).getByRole("button", { name: "Local (main)" });
    const worktreeBtn = within(workspaceBar).getByRole("button", { name: "New worktree" });
    expect(localBtn).toHaveAttribute("aria-pressed", "true");
    expect(worktreeBtn).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(worktreeBtn);
    expect(onUpdateLaunchpad).toHaveBeenCalledWith(
      repoDirectory.key,
      expect.objectContaining({ workMode: "worktree" }),
      expect.any(Object),
    );

    // Existing threads keep the compact icon-only ComposerWhere button instead of the launchpad bar.
    const existingThread: NavigationThreadSummary = {
      id: "thread-1",
      title: "First thread",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      linkedDirectories: [{ id: "repo", kind: "local", label: "Demo", path: "/repo/demo" }],
      inbox: { inInbox: false },
    };
    rerender(
      <Composer
        backends={[backendSummary()]}
        directory={repoDirectory}
        directories={[repoDirectory]}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={existingThread}
      />,
    );

    expect(screen.queryByRole("group", { name: "New thread workspace" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Where: Demo/ })).toBeInTheDocument();
  });

  it("preserves the draft on a failed first send and retries cleanly on the second submit", async () => {
    let attempt = 0;
    const onMaterializeLaunchpad = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Temporary provider timeout");
      }
    });

    render(
      <Composer
        backends={[backendSummary()]}
        directory={repoDirectory}
        directories={[repoDirectory]}
        disabled={false}
        launchpad={repoLaunchpad}
        onMaterializeLaunchpad={onMaterializeLaunchpad}
        onSelectDirectoryFromPicker={() => undefined}
        onUpdateLaunchpad={async () => undefined}
        skills={[]}
      />,
    );

    const input = screen.getByRole("textbox", { name: "New thread" });
    fireEvent.change(input, { target: { value: "Summarize the project architecture" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    });

    await waitFor(() => {
      expect(screen.getByText("Temporary provider timeout")).toBeInTheDocument();
    });
    expect(input).toHaveTextContent("Summarize the project architecture");
    expect(onMaterializeLaunchpad).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
    });

    await waitFor(() => {
      expect(onMaterializeLaunchpad).toHaveBeenCalledTimes(2);
    });
    expect(onMaterializeLaunchpad).toHaveBeenLastCalledWith(
      repoDirectory.key,
      [expect.objectContaining({ type: "text", text: "Summarize the project architecture" })],
      undefined,
      undefined,
      [],
    );
  });
});
