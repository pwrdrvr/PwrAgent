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
import { usePostOnboardingLaunchpad } from "../usePostOnboardingLaunchpad";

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

  // Scaling regression: moving the pointer repeatedly across the always-visible
  // LaunchpadWorkspaceBar on a non-git / unborn repo must not spawn O(hovers)
  // forced Git status refreshes.
  it("deduplicates repeated pointer crossings over disabled worktree controls into one Git refresh per cooldown", () => {
    const refreshDirectoryGitStatuses = vi.fn(async () => ({ scheduledCount: 1 }));
    const unbornDirectory: NavigationDirectorySummary = {
      ...repoDirectory,
      key: "directory:/repo/unborn",
      label: "Unborn",
      path: "/repo/unborn",
      gitStatus: {
        defaultBranch: "main",
        branches: ["main"],
        worktreeCreationAvailable: false,
        worktreeCreationUnavailableReason: "Publish an initial commit first.",
      },
    };
    const unbornLaunchpad: NavigationLaunchpadDraft = {
      ...repoLaunchpad,
      directoryKey: unbornDirectory.key,
      directoryLabel: unbornDirectory.label,
      directoryPath: unbornDirectory.path,
    };

    render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ refreshDirectoryGitStatuses } as DesktopApi}
        directory={unbornDirectory}
        directories={[unbornDirectory]}
        disabled={false}
        launchpad={unbornLaunchpad}
        onMaterializeLaunchpad={async () => undefined}
        onSelectDirectoryFromPicker={() => undefined}
        onUpdateLaunchpad={async () => undefined}
        skills={[]}
      />,
    );

    const workspaceMode = screen.getByRole("group", { name: "Workspace mode" });
    for (let hover = 0; hover < 40; hover += 1) {
      fireEvent.pointerEnter(workspaceMode);
      fireEvent.pointerLeave(workspaceMode);
    }
    expect(refreshDirectoryGitStatuses).toHaveBeenCalledTimes(1);
  });

  // MBT regression: if opening the directory launchpad fails, startNewWorktreeThread
  // must not blindly patch workMode (which would wipe launchpadError and mutate sticky settings).
  it("does not patch workMode when opening the directory launchpad fails in startNewWorktreeThread", async () => {
    const openDirectoryLaunchpad = vi.fn(async () => false);
    const updateDirectoryLaunchpad = vi.fn(async () => undefined);
    let capturedHook: ReturnType<typeof usePostOnboardingLaunchpad> | undefined;

    function Harness() {
      capturedHook = usePostOnboardingLaunchpad({
        desktopApi: { listBackends: vi.fn() } as unknown as DesktopApi,
        navigation: {
          directories: [repoDirectory],
          loaded: true,
          selectedThreadKey: "thread:codex:t1",
          totalThreadCount: 1,
          threadLensesEmpty: false,
          threads: [{ id: "t1" }],
          inboxThreads: [],
          recentThreads: [],
          pendingLaunchpadCreations: [],
          selectedThread: { source: "codex" },
          openDirectoryLaunchpad: openDirectoryLaunchpad as never,
          openWorkspaceLaunchpad: vi.fn(async () => undefined),
          updateDirectoryLaunchpad,
        },
        backendSummaries: { backends: [backendSummary()], loaded: true },
        startupBackend: backendSummary(),
        onboardingCompleted: true,
        onboardingOpen: null,
        mainView: "thread",
        remoteReadsSuspended: false,
        launchpadConnectionsDock: "launchpad",
        launchpadConnectionsDockExplicit: false,
        settingsFailed: false,
        onShowThreadView: vi.fn(),
        setNoAgentLanding: vi.fn(),
        showAppNotice: vi.fn(),
        dismissAppNotice: vi.fn(),
        openSettingsSection: vi.fn(),
        onRunSetup: vi.fn(),
      });
      return null;
    }

    render(<Harness />);
    await act(async () => {
      await capturedHook!.threadViewProps.onStartNewWorktreeThread(repoDirectory);
    });

    expect(openDirectoryLaunchpad).toHaveBeenCalledTimes(1);
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  // MBT concurrency regression: when a second startNewWorktreeThread call
  // supersedes an in-flight first call, the stale first completion must not
  // patch workMode on the superseded directory.
  it("ignores a stale startNewWorktreeThread completion superseded by a newer request", async () => {
    const firstOpen = Promise.withResolvers<boolean>();
    const secondOpen = Promise.withResolvers<boolean>();
    const openDirectoryLaunchpad = vi
      .fn()
      .mockImplementationOnce(() => firstOpen.promise)
      .mockImplementationOnce(() => secondOpen.promise);
    const updateDirectoryLaunchpad = vi.fn(async () => undefined);
    const secondDirectory: NavigationDirectorySummary = {
      ...repoDirectory,
      key: "directory:/repo/second",
      label: "Second",
      path: "/repo/second",
    };
    let capturedHook: ReturnType<typeof usePostOnboardingLaunchpad> | undefined;

    function Harness() {
      capturedHook = usePostOnboardingLaunchpad({
        desktopApi: { listBackends: vi.fn() } as unknown as DesktopApi,
        navigation: {
          directories: [repoDirectory, secondDirectory],
          loaded: true,
          selectedThreadKey: "thread:codex:t1",
          totalThreadCount: 1,
          threadLensesEmpty: false,
          threads: [{ id: "t1" }],
          inboxThreads: [],
          recentThreads: [],
          pendingLaunchpadCreations: [],
          selectedThread: { source: "codex" },
          openDirectoryLaunchpad,
          openWorkspaceLaunchpad: vi.fn(async () => undefined),
          updateDirectoryLaunchpad,
        },
        backendSummaries: { backends: [backendSummary()], loaded: true },
        startupBackend: backendSummary(),
        onboardingCompleted: true,
        onboardingOpen: null,
        mainView: "thread",
        remoteReadsSuspended: false,
        launchpadConnectionsDock: "launchpad",
        launchpadConnectionsDockExplicit: false,
        settingsFailed: false,
        onShowThreadView: vi.fn(),
        setNoAgentLanding: vi.fn(),
        showAppNotice: vi.fn(),
        dismissAppNotice: vi.fn(),
        openSettingsSection: vi.fn(),
        onRunSetup: vi.fn(),
      });
      return null;
    }

    render(<Harness />);
    let firstPromise!: Promise<void>;
    let secondPromise!: Promise<void>;
    act(() => {
      firstPromise = capturedHook!.threadViewProps.onStartNewWorktreeThread(repoDirectory);
      secondPromise = capturedHook!.threadViewProps.onStartNewWorktreeThread(secondDirectory);
    });
    await act(async () => {
      firstOpen.resolve(true);
      await firstPromise;
    });
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();

    await act(async () => {
      secondOpen.resolve(true);
      await secondPromise;
    });
    expect(updateDirectoryLaunchpad).toHaveBeenCalledExactlyOnceWith(
      secondDirectory.key,
      { workMode: "worktree" },
      { stickySettingsChanged: true },
    );
  });

  // MBT regression: while an optimistic first thread is in navigation.threads before
  // ownerIndexPage.counts.total catches up from 0, hasAnyThreads must stay true so
  // the connections dock does not flap back to auto-deferred sidebar mode.
  it("treats optimistic threads as existing threads even before ownerIndexPage counts.total updates", () => {
    let capturedHook: ReturnType<typeof usePostOnboardingLaunchpad> | undefined;

    function Harness() {
      capturedHook = usePostOnboardingLaunchpad({
        desktopApi: { listBackends: vi.fn() } as unknown as DesktopApi,
        navigation: {
          directories: [repoDirectory],
          loaded: true,
          selectedThreadKey: "thread:codex:t1",
          totalThreadCount: 0,
          threadLensesEmpty: false,
          threads: [{ id: "t1" }],
          inboxThreads: [],
          recentThreads: [],
          pendingLaunchpadCreations: [],
          selectedThread: { source: "codex" },
          openDirectoryLaunchpad: vi.fn(async () => true) as never,
          openWorkspaceLaunchpad: vi.fn(async () => undefined),
          updateDirectoryLaunchpad: vi.fn(async () => undefined),
        },
        backendSummaries: { backends: [backendSummary()], loaded: true },
        startupBackend: backendSummary(),
        onboardingCompleted: true,
        onboardingOpen: null,
        mainView: "thread",
        remoteReadsSuspended: false,
        launchpadConnectionsDock: "launchpad",
        launchpadConnectionsDockExplicit: false,
        settingsFailed: false,
        onShowThreadView: vi.fn(),
        setNoAgentLanding: vi.fn(),
        showAppNotice: vi.fn(),
        dismissAppNotice: vi.fn(),
        openSettingsSection: vi.fn(),
        onRunSetup: vi.fn(),
      });
      return null;
    }

    render(<Harness />);
    expect(capturedHook!.threadViewProps.launchpadConnectionsDock).toBe("launchpad");
  });

  // Review regression: once Thread 2 materializes optimistically into navigation.threads
  // before ownerIndexPage.counts.total catches up from 1 to 2, totalThreadCount must
  // reflect the loadedThreadCount floor so SecondThreadWorktreePrompt stays suppressed.
  it("floors totalThreadCount by loadedThreadCount when optimistic Thread 2 materializes", () => {
    let capturedHook: ReturnType<typeof usePostOnboardingLaunchpad> | undefined;

    function Harness() {
      capturedHook = usePostOnboardingLaunchpad({
        desktopApi: { listBackends: vi.fn() } as unknown as DesktopApi,
        navigation: {
          directories: [repoDirectory],
          loaded: true,
          selectedThreadKey: "thread:codex:t1",
          totalThreadCount: 1,
          threadLensesEmpty: false,
          threads: [{ id: "t1" }, { id: "t2" }],
          inboxThreads: [],
          recentThreads: [],
          pendingLaunchpadCreations: [],
          selectedThread: { source: "codex" },
          openDirectoryLaunchpad: vi.fn(async () => true) as never,
          openWorkspaceLaunchpad: vi.fn(async () => undefined),
          updateDirectoryLaunchpad: vi.fn(async () => undefined),
        },
        backendSummaries: { backends: [backendSummary()], loaded: true },
        startupBackend: backendSummary(),
        onboardingCompleted: true,
        onboardingOpen: null,
        mainView: "thread",
        remoteReadsSuspended: false,
        launchpadConnectionsDock: "launchpad",
        launchpadConnectionsDockExplicit: false,
        settingsFailed: false,
        onShowThreadView: vi.fn(),
        setNoAgentLanding: vi.fn(),
        showAppNotice: vi.fn(),
        dismissAppNotice: vi.fn(),
        openSettingsSection: vi.fn(),
        onRunSetup: vi.fn(),
      });
      return null;
    }

    render(<Harness />);
    expect(capturedHook!.threadViewProps.totalThreadCount).toBe(2);
  });
});
