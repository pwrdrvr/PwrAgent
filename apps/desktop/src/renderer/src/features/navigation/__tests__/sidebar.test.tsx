import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { renderSubthreadPages } from "../SubthreadPagination";
import { navigationIdentityKey } from "../../../lib/navigation-query-state";
import { readEvacuationUi, resetEvacuationUi } from "../../federation/evacuation-ui-store";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import type {
  NavigationAttentionScope,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationReactionFacet,
  NavigationReactionFilter,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
} from "@pwragent/shared/contracts/navigation";
import type { NavigationWindowResource } from "../../../lib/navigation-window-queries";
import type { NavigationDirectoryView, NavigationPresentedThread } from "../../../lib/navigation-loaded-rows";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { THREAD_SETTLE_FEDERATION_CAPABILITY } from "@pwragent/shared/contracts/thread-settle";
import {
  DEFAULT_PROJECT_FORGE_AUTOMATION,
  type ProjectForgeAutomation,
  type ProjectHeldWakeup,
} from "@pwragent/shared/project-forge-automation";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { type DesktopPwrAgentProfileSummary } from "@pwragent/shared/contracts/settings";
import { type FederationCapability } from "@pwragent/shared/contracts/federation";
import {
  type NavigationDirectorySummary,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { type ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { FederationThreadTarget } from "../../chrome/federation-thread-targets";
import { findPeerCounterpartDirectory, type ProjectIdentity } from "../../../lib/federation-project-match";
import { resetSubAgentActivityStore } from "../../../lib/sub-agent-activity";
import type {
  CheckFederationTargetProject,
  FederationProjectDirectory,
} from "../../chrome/useFederationProjectStates";
import { HOVER_TRANSITION_GRACE_MS } from "../../../lib/useHoverTransitionGrace";
import { TOOLTIP_GAP } from "../../../lib/tooltip-placement";
import { HOVER_CARD_SWAP_REST_MS } from "../../../lib/hover-card-bridge";
import { LENS_CARD_HOVER_DELAY_MS } from "../LensCard";
import { RendererUpdateEvent, snapshotRendererUpdates } from "../../../lib/renderer-update-diagnostics";
import { DRAFT_REACTIONS_RESOURCE_PREFIX, PINNED_GROUP_RESOURCE_ID } from "../../../lib/navigation-window-demand";
import { PROJECT_CARD_HOVER_DELAY_MS } from "../ProjectHeaderCard";
import { ThreadMetaChips } from "../ThreadMetaChips";
import { TOP_DOCK_CLASS, DOCK_RESERVE_PROPERTY, topDockReserve } from "../selected-thread-dock-reserve";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import { ThreadDependencyIndicatorsContext } from "../../thread-dependencies/useThreadDependencyIndicators";
import { ThreadMaintenanceLauncherContext } from "../../maintenance/thread-maintenance-launcher";
import {
  summarizeThreadPrWatches,
  ThreadPrWatchIndicatorsContext,
} from "../../pr-watches/useThreadPrWatchIndicators";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  ThreadForgeAutomationProvider,
  useForgeAutomationOpener,
} from "../../forge-automation/thread-hands-off";
import type { Editor } from "@tiptap/react";
import { ComposerTiptapInput } from "../../composer/ComposerTiptapInput";
import { ThreadFindBar } from "../../thread-detail/ThreadFindBar";
import {
  documentTabStops,
  pressEscape,
  pressKey,
  pressTab,
} from "../../../test/tab-walk";

/**
 * The whole row card for a thread, given any element inside it (the
 * open-thread button, a title text node's span, a chip, …).
 *
 * The open-thread button is an EMPTY full-card overlay: the title line,
 * chip flow, and status indicator are its SIBLINGS inside `.thread-row`,
 * because they carry buttons of their own and a button inside a button
 * is invalid (see ThreadRow). Assertions about a row's content have to
 * scope to the card, not to the button.
 */
function threadCard(element: HTMLElement): HTMLElement {
  const card = element.closest(".thread-row");
  if (!(card instanceof HTMLElement)) {
    throw new Error("Expected the element to sit inside .thread-row");
  }
  return card;
}

async function clickElement(element: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(element);
  });
}

/** A key pressed on whatever holds focus, as the keyboard sends it. */
function withMockScrollIntoView(): {
  scrollIntoView: ReturnType<typeof vi.fn>;
  restore: () => void;
} {
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });

  return {
    scrollIntoView,
    restore: () => {
      if (originalScrollIntoView) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollIntoView",
          originalScrollIntoView,
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    },
  };
}

const backends: BackendSummary[] = [
  {
    kind: "codex",
    label: "Codex app server",
    available: true,
    methods: ["thread/start"],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      archiveThread: true,
      restoreThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: false,
      approvalRequests: false,
      multiDirectoryThreads: true,
    },
    executionModes: [
      {
        mode: "default",
        label: "Default Access",
        available: true,
        isDefault: true,
      },
      {
        mode: "full-access",
        label: "Full Access",
        available: true,
      },
    ],
  },
  {
    kind: "acp:grok",
    label: "Grok",
    available: false,
    methods: [],
    capabilities: {
      listThreads: false,
      createThread: false,
      resumeThread: false,
      archiveThread: false,
      restoreThread: false,
      renameThread: false,
      readThread: false,
      startTurn: false,
      interruptTurn: false,
      steerTurn: false,
      transcriptPagination: false,
      toolUse: false,
      approvalRequests: false,
      multiDirectoryThreads: false,
    },
    executionModes: [
      {
        mode: "default",
        label: "Default Access",
        available: false,
        isDefault: true,
        unavailableReason: "Grok CLI is not installed",
      },
    ],
    unavailableReason: "Grok CLI is not installed",
  },
];

const sharedThread = {
  id: "thread-1",
  title: "Cross-project cleanup",
  titleSource: "explicit" as const,
  summary: "Line up the desktop shell with the app server",
  source: "codex" as const,
  gitBranch: "codex/thread-centric-ui",
  executionMode: "default" as const,
  updatedAt: Date.now(),
  inbox: {
    inInbox: true,
    reason: "new-thread" as const,
  },
  linkedDirectories: [
    {
      id: "dir-a",
      label: "PwrAgent",
      path: "/Users/fixture-user/pwrdrvr/PwrAgent",
      worktreePath: "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent",
      kind: "worktree" as const,
    },
  ],
};

const pullRequestThread: NavigationThreadSummary = {
  ...sharedThread,
  prs: [
    {
      provider: "github.com",
      number: 202,
      org: "ExampleOrg",
      repo: "ExampleApp",
      state: "passing",
      url: "https://github.com/ExampleOrg/ExampleApp/pull/202",
    },
  ],
};

const localThread = {
  ...sharedThread,
  id: "thread-local",
  title: "Local checkout cleanup",
  linkedDirectories: [
    {
      id: "dir-local",
      label: "PwrAgent",
      path: "/Users/fixture-user/pwrdrvr/PwrAgent",
      kind: "local" as const,
    },
  ],
};

const updatedSinceSeenThread = {
  ...sharedThread,
  id: "thread-updated",
  title: "Updated thread",
  inbox: {
    inInbox: true,
    reason: "updated-since-seen" as const,
    lastSeenUpdatedAt: sharedThread.updatedAt - 1,
  },
};

const directories: NavigationDirectorySummary[] = [
  {
    key: "directory:/Users/fixture-user/pwrdrvr/PwrAgent",
    kind: "directory",
    label: "PwrAgent",
    path: "/Users/fixture-user/pwrdrvr/PwrAgent",
    threadKeys: ["codex:thread-1"],
    needsAttentionCount: 1,
    latestUpdatedAt: sharedThread.updatedAt,
    gitStatus: {
      currentBranch: "main",
      upstreamBranch: "origin/main",
      syncState: "in-sync",
      branches: ["main", "release"],
    },
  },
];

function createDataTransfer(threadKey: string) {
  return {
    effectAllowed: "move",
    getData: vi.fn((type: string) => (type === "text/plain" ? threadKey : "")),
    setDragImage: vi.fn(),
    setData: vi.fn(),
  };
}

const THREAD_PIN_POINTER_ID = 41;

/** Keep the selected root in its exact query, outside the loaded pin range. */
function offPageSelectedPinNavigation(
  threads: NavigationThreadSummary[],
  selected: NavigationThreadSummary,
) {
  const directory = { ...directories[0]!, threadKeys: threads.map(threadSummaryIdentityKey) };
  const resources = new Map<string, NavigationWindowResource>();
  const add = (id: string, query: NavigationQueryRequest["query"], population = threads) => {
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query };
    const page = navigationQueryFixture(request, { directories: [directory], threads: population });
    resources.set(id, { id, loading: false, state: { ...createNavigationPageState(request), page } });
    return page;
  };
  const directoryRows = add("directory-index", { kind: "directory-index" }).directories ?? [];
  const pins = add(`directory-pins:${directory.key}`, { kind: "directory", directoryKey: directory.key, roots: "pinned" },
    threads.filter((thread) => threadSummaryIdentityKey(thread) !== threadSummaryIdentityKey(selected)));
  pins.complete = false;
  pins.nextCursor = "more-pins";
  add(`directory:${directory.key}`, { kind: "directory", directoryKey: directory.key, roots: "unpinned" });
  const ownerInstanceId = selected.federation?.ref.target.scope === "remote"
    ? selected.federation.ref.target.instanceId : undefined;
  const exact = add(ownerInstanceId ? "selected-viewer-mount" : "selected-context", {
    kind: "exact", includeAncestry: true,
    identities: [{ backend: selected.source, threadId: selected.id, ownerInstanceId }],
  });
  exact.selectionDirectory = directoryRows[0];
  return {
    presentationReady: true, resources, directories: directoryRows, selectedDirectoryKeys: undefined, connected: true,
    invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
    rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined,
  };
}

function startThreadPinPointerDrag(
  element: Element,
  point: { x: number; y: number },
): void {
  fireEvent.pointerDown(element, {
    button: 0,
    clientX: point.x,
    clientY: point.y,
    pointerId: THREAD_PIN_POINTER_ID,
  });
}

function moveThreadPinPointer(
  point: { x: number; y: number },
): void {
  fireEvent.pointerMove(window, {
    buttons: 1,
    clientX: point.x,
    clientY: point.y,
    pointerId: THREAD_PIN_POINTER_ID,
  });
}

function releaseThreadPinPointer(
  point: { x: number; y: number },
): void {
  fireEvent.pointerUp(window, {
    button: 0,
    clientX: point.x,
    clientY: point.y,
    pointerId: THREAD_PIN_POINTER_ID,
  });
}

function mockElementRect(element: Element, top: number, height: number, left = 0, width = 300): void {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    bottom: top + height,
    height,
    left,
    right: left + width,
    toJSON: () => ({}),
    top,
    width,
    x: left,
    y: top,
  });
}

/**
 * The rendered order of one sub-thread tray. Sub-agent groups and child rows
 * are siblings in the same list, so their relative order — and which of them
 * carries the nested indent — is the placement contract under test.
 */
function subthreadTrayItems(
  container: HTMLElement,
  selector = ".subthread-list",
): string[] {
  const tray = container.querySelector(selector);
  if (!(tray instanceof HTMLElement)) {
    throw new Error(`Expected a ${selector} tray`);
  }
  return Array.from(tray.children).map((item) => {
    const subAgentOwner = item.getAttribute("data-subagents-thread");
    if (subAgentOwner) {
      const nested = item.classList.contains("native-subagents--nested");
      return `sub-agents${nested ? "(nested)" : ""}:${subAgentOwner}`;
    }
    const title = item.querySelector(".thread-row__title");
    if (!title) {
      throw new Error("Expected a tray entry to be a sub-agent group or a thread row");
    }
    return `thread:${title.textContent}`;
  });
}

const nativeParentThread: NavigationThreadSummary = {
  ...sharedThread,
  id: "thread-native-tray-parent",
  title: "Coordinate the launch",
  codexNativeSubAgents: [
    {
      threadId: "thread-parent-worker",
      title: "Draft the launch plan",
      depth: 1,
      agentNickname: "parent-scout",
      agentRole: "researcher",
      threadStatus: "idle",
    },
  ],
};

const nativeChildThread: NavigationThreadSummary = {
  ...sharedThread,
  id: "thread-native-tray-child",
  title: "Review the rollout",
  parentThreadId: nativeParentThread.id,
  parentThreadBackend: "codex",
  codexNativeSubAgents: [
    {
      threadId: "thread-child-worker",
      title: "Check the rollout gates",
      depth: 1,
      agentNickname: "child-scout",
      agentRole: "reviewer",
      threadStatus: "active",
    },
    {
      threadId: "thread-child-worker-two",
      title: "Summarize the gate results",
      depth: 2,
      agentNickname: "child-summarizer",
      agentRole: "writer",
      threadStatus: "idle",
    },
  ],
};

/** A menu row's label, without the shortcut chord drawn beside it. */
function menuItemLabel(item: HTMLElement): string {
  return [...item.childNodes]
    .filter((node) => !(node instanceof HTMLElement
      && node.classList.contains("thread-context-menu__shortcut")))
    .map((node) => node.textContent)
    .join("");
}

/** Shortcut labels follow the host platform; these tests read macOS glyphs. */
function stubMacPlatform(): void {
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: { platform: "darwin" },
  });
}

afterEach(() => {
  delete (window as Window & { pwragent?: unknown }).pwragent;
  delete (window as unknown as {
    __pwragentFederationLabel?: unknown;
  }).__pwragentFederationLabel;
  delete (window as unknown as {
    __pwragentFederationTarget?: unknown;
  }).__pwragentFederationTarget;
  vi.restoreAllMocks();
  vi.useRealTimers();
  document
    .querySelectorAll(".thread-row--drag-image")
    .forEach((element) => element.remove());
  cleanup();
});

describe("Sidebar", () => {
  it("keeps a loaded thread snapshot visible when its refresh fails", () => {
    const staleThread: NavigationThreadSummary = {
      ...sharedThread,
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "remote-instance" },
          threadId: sharedThread.id,
        },
        instanceLabel: "Remote fixture",
        peerStatus: "disconnected",
      },
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        error="Error invoking remote method: peer is not connected"
        inboxThreads={[staleThread]}
        loaded
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[staleThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(
      threadCard(screen.getByRole("button", { name: /^Cross-project cleanup/ })),
    ).toHaveClass("is-remote-offline");
    expect(
      screen.queryByText("Error invoking remote method: peer is not connected"),
    ).not.toBeInTheDocument();
  });

  it("labels a remote window without showing the controller's runtime identity", () => {
    (window as unknown as {
      __pwragentFederationLabel?: unknown;
    }).__pwragentFederationLabel = "Tart VM";
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = {
      scope: "remote",
      instanceId: "remote-instance",
    };

    render(
      <Sidebar
        activeProfile="dev"
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        profiles={[]}
        runtimeIdentity={{
          branch: "controller-branch",
          cwd: "/controller/repo",
        }}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The remote identity is a profile-style pill (full name, tooltip +
    // copy carry the instance id), not a truncated masthead suffix.
    const remotePill = screen.getByLabelText("Remote instance");
    expect(remotePill).toHaveTextContent("Remote · Tart VM");
    expect(remotePill).not.toHaveTextContent("remote-instance");
    expect(
      screen.getByRole("button", {
        name: "Remote instance: Tart VM. Copy instance id.",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Runtime identity")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("PwrAgent profile")).not.toBeInTheDocument();
    expect(screen.queryByText("controller-branch")).not.toBeInTheDocument();
  });

  it("scrolls a newly selected thread row into view", () => {
    const { scrollIntoView, restore } = withMockScrollIntoView();
    const nextThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-next",
      title: "Next thread from history",
    };

    try {
      const { rerender } = render(
        <Sidebar
          backends={backends}
          browseMode="recents"
          directories={directories}
          inboxThreads={[sharedThread, nextThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-1"
          threads={[sharedThread, nextThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );
      scrollIntoView.mockClear();

      rerender(
        <Sidebar
          backends={backends}
          browseMode="recents"
          directories={directories}
          inboxThreads={[sharedThread, nextThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-next"
          threads={[sharedThread, nextThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      expect(scrollIntoView).toHaveBeenCalledWith({
        block: "nearest",
      });
    } finally {
      restore();
    }
  });

  it("expands a user-collapsed directory and scrolls the selected thread into view", async () => {
    const { scrollIntoView, restore } = withMockScrollIntoView();
    const nextThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-in-projectb",
      title: "History target inside ProjectB",
      linkedDirectories: [
        {
          id: "dir-projectb",
          label: "ProjectB",
          path: "/Users/fixture-user/pwrdrvr/ProjectB",
          kind: "local" as const,
        },
      ],
    };
    const projectBDirectory: NavigationDirectorySummary = {
      key: "directory:/Users/fixture-user/pwrdrvr/ProjectB",
      kind: "directory",
      label: "ProjectB",
      path: "/Users/fixture-user/pwrdrvr/ProjectB",
      threadKeys: ["codex:thread-in-projectb"],
      needsAttentionCount: 0,
      latestUpdatedAt: nextThread.updatedAt,
    };

    try {
      const { rerender } = render(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={[directories[0]!, projectBDirectory]}
          inboxThreads={[sharedThread, nextThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-1"
          threads={[sharedThread, nextThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      const projectBSummary = screen
        .getAllByRole("button", { name: /ProjectB/i })
        .find((button) => button.hasAttribute("aria-expanded"));
      expect(projectBSummary).toBeDefined();
      expect(projectBSummary).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(projectBSummary!);
      expect(projectBSummary).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(projectBSummary!);
      expect(projectBSummary).toHaveAttribute("aria-expanded", "false");
      scrollIntoView.mockClear();

      rerender(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={[directories[0]!, projectBDirectory]}
          inboxThreads={[sharedThread, nextThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-in-projectb"
          threads={[sharedThread, nextThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      await waitFor(() => {
        expect(projectBSummary).toHaveAttribute("aria-expanded", "true");
      });
      expect(
        screen.getByRole("button", { name: "History target inside ProjectB" }),
      ).toBeInTheDocument();
      expect(scrollIntoView).toHaveBeenCalledWith({
        block: "nearest",
      });
    } finally {
      restore();
    }
  });

  it("reveals a selected child through collapsed directory and parent disclosures", async () => {
    const { scrollIntoView, restore } = withMockScrollIntoView();
    const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
    const onSetSubthreadsCollapsed = vi.fn(async () => undefined);
    const pinnedThread: NavigationThreadSummary = {
      ...updatedSinceSeenThread,
      pinnedRank: "1024",
    };
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-parent",
      title: "Collapsed parent thread",
      subthreadsCollapsed: true,
    };
    const childThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-child",
      title: "Hidden selected child",
      parentThreadId: parentThread.id,
    };
    const collapsedDirectory: NavigationDirectorySummary = {
      ...directories[0]!,
      directoryThreadsCollapsed: true,
      threadKeys: [
        "codex:thread-updated",
        "codex:thread-parent",
        "codex:thread-child",
      ],
    };
    const renderSidebar = (params: {
      directoryThreadsCollapsed: boolean;
      subthreadsCollapsed: boolean;
    }) => (
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...collapsedDirectory,
            directoryThreadsCollapsed: params.directoryThreadsCollapsed,
          },
        ]}
        inboxThreads={[pinnedThread, parentThread, childThread]}
        loading={false}
        creatingThread={undefined}
        revealSelectedThreadRequest={1}
        selectedItemKey="codex:thread-child"
        threads={[
          pinnedThread,
          {
            ...parentThread,
            subthreadsCollapsed: params.subthreadsCollapsed,
          },
          childThread,
        ]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
        onSetSubthreadsCollapsed={onSetSubthreadsCollapsed}
      />
    );

    try {
      const { rerender } = render(
        renderSidebar({
          directoryThreadsCollapsed: true,
          subthreadsCollapsed: true,
        }),
      );

      expect(
        screen.getByRole("button", {
          name: "Show unpinned threads for PwrAgent",
        }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Hidden selected child" }),
      ).not.toBeInTheDocument();
      await waitFor(() => {
        expect(onSetDirectoryThreadsCollapsed).toHaveBeenCalledWith(
          expect.objectContaining({ key: collapsedDirectory.key }),
          false,
        );
        expect(onSetSubthreadsCollapsed).toHaveBeenCalledWith(
          expect.objectContaining({ id: parentThread.id }),
          false,
        );
      });

      scrollIntoView.mockClear();
      rerender(
        renderSidebar({
          directoryThreadsCollapsed: false,
          subthreadsCollapsed: false,
        }),
      );

      expect(
        await screen.findByRole("button", { name: "Hidden selected child" }),
      ).toBeInTheDocument();
      expect(scrollIntoView).toHaveBeenCalledWith({
        block: "nearest",
      });
    } finally {
      restore();
    }
  });

  it("reveals a selected thread after its directory membership refreshes", async () => {
    const { scrollIntoView, restore } = withMockScrollIntoView();
    const refreshedThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-after-refresh",
      title: "History target after refresh",
      linkedDirectories: [
        {
          id: "dir-projectb",
          label: "ProjectB",
          path: "/Users/fixture-user/pwrdrvr/ProjectB",
          kind: "local" as const,
        },
      ],
    };
    const projectBWithoutThread: NavigationDirectorySummary = {
      key: "directory:/Users/fixture-user/pwrdrvr/ProjectB",
      kind: "directory",
      label: "ProjectB",
      path: "/Users/fixture-user/pwrdrvr/ProjectB",
      threadKeys: [],
      needsAttentionCount: 0,
      latestUpdatedAt: refreshedThread.updatedAt,
    };
    const projectBWithThread: NavigationDirectorySummary = {
      ...projectBWithoutThread,
      threadKeys: ["codex:thread-after-refresh"],
    };

    try {
      const { rerender } = render(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={[directories[0]!, projectBWithoutThread]}
          inboxThreads={[sharedThread, refreshedThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-1"
          threads={[sharedThread, refreshedThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      const projectBSummary = screen
        .getAllByRole("button", { name: /ProjectB/i })
        .find((button) => button.hasAttribute("aria-expanded"));
      expect(projectBSummary).toBeDefined();
      fireEvent.click(projectBSummary!);
      expect(projectBSummary).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(projectBSummary!);
      expect(projectBSummary).toHaveAttribute("aria-expanded", "false");
      scrollIntoView.mockClear();

      rerender(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={[directories[0]!, projectBWithoutThread]}
          inboxThreads={[sharedThread, refreshedThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-after-refresh"
          threads={[sharedThread, refreshedThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );
      expect(projectBSummary).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByRole("button", { name: "History target after refresh" }),
      ).not.toBeInTheDocument();

      rerender(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={[directories[0]!, projectBWithThread]}
          inboxThreads={[sharedThread, refreshedThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-after-refresh"
          threads={[sharedThread, refreshedThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      await waitFor(() => {
        expect(projectBSummary).toHaveAttribute("aria-expanded", "true");
      });
      expect(
        screen.getByRole("button", { name: "History target after refresh" }),
      ).toBeInTheDocument();
      expect(scrollIntoView).toHaveBeenCalledWith({
        block: "nearest",
      });
    } finally {
      restore();
    }
  });

  it("shows owner-known active counts while startup discovery is checking", () => {
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" } };
    const page = navigationQueryFixture(request, { directories, threads: [{ ...sharedThread, threadStatus: "active" }] });
    page.coverage = { state: "checking" };
    render(<Sidebar backends={backends} browseMode="inbox" directories={directories}
      threads={[sharedThread]} inboxThreads={[]} loading={false} creatingThread={undefined}
      selectedItemKey="codex:thread-1" onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined}
      pagedNavigation={{ presentationReady: true, resources: new Map([["directory-index", { id: "directory-index", loading: false,
        state: { ...createNavigationPageState(request), page } }]]), directories: [], selectedDirectoryKeys: undefined, connected: true,
        invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
        rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined }} />);
    expect(screen.getByRole("tab", { name: "Attention, 1 active thread, 0 threads to review" })).toBeInTheDocument();
  });

  it("hides child pagers when a typed disconnection has opaque copy", () => {
    const parent = { source: "codex", id: "parent" } as NavigationThreadSummary;
    const id = "children:" + navigationIdentityKey({ backend: parent.source, threadId: parent.id });
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" } };
    const state = { ...createNavigationPageState(request), error: "Opaque", errorCode: WireErrorCode.ERR_PEER_DISCONNECTED };
    const resources = new Map([[id, { id, loading: false, state }]]);
    const paged = { presentationReady: true, resources, directories: [], selectedDirectoryKeys: undefined, connected: true,
      invalidate: vi.fn(), refresh: vi.fn(), loadMore: vi.fn(), rebaseline: vi.fn(), restart: vi.fn(), setVisibleAnchor: vi.fn() };
    expect(renderSubthreadPages(parent, paged)).toHaveLength(0);
    expect(renderSubthreadPages(parent, { ...paged, resources: new Map([[id, { id, loading: false,
      state: { ...state, errorCode: WireErrorCode.ERR_OVERLOADED_BUSY } }]]) })).toHaveLength(1);
  });

  it("leaves an offline peer out of the Drafts lens and reports read failures only as toasts", () => {
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" } };
    const page = { ...navigationQueryFixture(request, { directories, threads: [] }), nextCursor: "next" };
    const resource = (id: string, error: string, errorCode?: WireErrorCode) => ({ id, loading: false,
      state: { ...createNavigationPageState(request), page, stale: true, error, errorCode } });
    render(<Sidebar backends={backends} browseMode="drafts" directories={directories}
      threads={[]} inboxThreads={[]} loading={false} creatingThread={undefined}
      selectedItemKey={undefined} onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined}
      pagedNavigation={{ presentationReady: true, resources: new Map([
        ["drafts:opaque", resource("drafts:opaque", "Opaque", WireErrorCode.ERR_PEER_OFFLINE)],
        ["drafts:peer-offline", resource("drafts:peer-offline", "Federation peer peer-offline is not connected.")],
        ["drafts:peer-broken", resource("drafts:peer-broken", "Navigation owner exploded.")],
      ]), directories: [], selectedDirectoryKeys: undefined, connected: true,
        invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
        rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined }} />);
    // The broken peer is the control: its list still pages. App raises its toast.
    expect(screen.getAllByRole("button", { name: "Load more threads" })).toHaveLength(1);
    expect(screen.queryByText(/not connected|exploded|Couldn't load/)).not.toBeInTheDocument();
  });

  it("renders Inbox as the first thread lens and keeps directory rows available", () => {
    const onOpenSettings = vi.fn();
    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenSettings={onOpenSettings}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole("heading", { level: 2, name: "Browse" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Thread browser" })).toBeInTheDocument();
    const lensTabs = within(
      screen.getByRole("tablist", { name: "Thread lenses" })
    ).getAllByRole("tab");
    // Icon tabs need a complete accessible name, whether it comes from the
    // tab's label or the Attention readouts' named graphic.
    const lensNames = [
      "Attention, 0 active threads, 1 thread to review",
      // Drafts announces its emptiness even though it shows no badge: the
      // vanishing count is only readable if you can see the row.
      "Drafts, No threads with unsent drafts",
      "Updated",
      "Created",
      "Directories",
    ];
    expect(lensTabs).toHaveLength(lensNames.length);
    lensNames.forEach((name, index) => {
      expect(lensTabs[index]).toHaveAccessibleName(name);
    });
    expect(lensTabs[4]).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByText("PwrAgent").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Cross-project cleanup").length).toBeGreaterThan(0);
    expect(screen.getAllByText("OpenAI").length).toBeGreaterThan(0);
  });

  it("shows masthead action tooltips and preserves button handlers", async () => {
    const onOpenAutomations = vi.fn();
    const onOpenSettings = vi.fn();
    const onCreateThread = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={onCreateThread}
        onOpenAutomations={onOpenAutomations}
        onOpenLaunchpad={async () => undefined}
        onOpenSettings={onOpenSettings}
        onSelectThread={() => undefined}
      />
    );

    const searchButton = screen.getByRole("button", { name: "Search threads" });
    fireEvent.mouseEnter(searchButton);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "Quick Thread List Search  (Ctrl+K)\nOpen Search All  (Ctrl+Shift+F)\nContext Search  (Ctrl+F) — Thread List in sidebar, Thread Chat elsewhere",
    );
    fireEvent.mouseLeave(searchButton);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    const automationsButton = screen.getByRole("button", { name: "Open automations" });
    fireEvent.mouseEnter(automationsButton);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Open automations");
    fireEvent.click(automationsButton);
    expect(onOpenAutomations).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    const settingsButton = screen.getByRole("button", { name: "Open settings" });
    fireEvent.focus(settingsButton);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Open settings");
    fireEvent.blur(settingsButton);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(settingsButton);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // With no directory in context the New Thread button has no flyout, so it
    // keeps a plain "New thread" tooltip for parity with its siblings. The
    // tooltip/flyout live on the wrapper, so hover the wrapper, not the button.
    const newThreadButton = screen.getByRole("button", { name: "New thread" });
    fireEvent.mouseEnter(newThreadButton.parentElement as HTMLElement);
    expect((await screen.findByRole("tooltip")).textContent).toBe("New thread");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    vi.useFakeTimers();
    fireEvent.mouseLeave(newThreadButton.parentElement as HTMLElement);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(newThreadButton);
    expect(onCreateThread).toHaveBeenCalledTimes(1);
  });

  it("opens each thread lens's card under the switch and preserves selection", async () => {
    stubMacPlatform();
    const onBrowseModeChange = vi.fn();

    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={onBrowseModeChange}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const updatedTab = screen.getByRole("tab", { name: "Updated" });
    expect(updatedTab).toHaveAttribute("aria-keyshortcuts", "Meta+Alt+3");
    fireEvent.mouseEnter(updatedTab);
    // The same card as Attention's: the name, what the lens lists, and the
    // way to it. No line of text over the pickers.
    const updatedCard = await screen.findByRole("tooltip");
    expect(updatedCard).toHaveClass("attention-card", "lens-card");
    expect(updatedCard.querySelector(".attention-card__eyebrow")).toHaveTextContent("Updated");
    expect(updatedCard.querySelector(".attention-card__caption"))
      .toHaveTextContent("All threads, most recently updated first");
    expect(updatedTab).toHaveAttribute("aria-describedby", updatedCard.id);
    fireEvent.click(within(updatedCard).getByRole("button", { name: "Show Updated (⌥⌘3)" }));
    expect(onBrowseModeChange).toHaveBeenLastCalledWith("inbox");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    const createdTab = screen.getByRole("tab", { name: "Created" });
    fireEvent.focus(createdTab);
    const createdCard = await screen.findByRole("tooltip");
    expect(createdCard.querySelector(".attention-card__caption"))
      .toHaveTextContent("All threads, newest created first");
    expect(createdCard.querySelector(".attention-card__footer")).toHaveTextContent("Show Created (⌥⌘4)");

    // Selecting a lens still works and the card dismisses on click.
    fireEvent.click(createdTab);
    expect(onBrowseModeChange).toHaveBeenCalledWith("recents");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    // Directories has the card with its description and no Emoji section.
    fireEvent.focus(screen.getByRole("tab", { name: "Directories" }));
    const directoriesCard = await screen.findByRole("tooltip");
    expect(directoriesCard.querySelector(".attention-card__caption"))
      .toHaveTextContent("Threads grouped by linked Git directory");
    expect(within(directoriesCard).queryByRole("group", { name: "Emoji: any of" })).toBeNull();
  });

  it("disables the thread lenses, but keeps them explainable, when there are no threads", async () => {
    const onBrowseModeChange = vi.fn();

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        threads={[]}
        threadLensesEmpty
        onBrowseModeChange={onBrowseModeChange}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const tablist = screen.getByRole("tablist", { name: "Thread lenses" });
    const tabs = within(tablist).getAllByRole("tab");
    const directoriesTab = within(tablist).getByRole("tab", { name: "Directories" });
    for (const tab of tabs) {
      if (tab === directoriesTab) continue;
      expect(tab).toHaveAttribute("aria-disabled", "true");
      // aria-disabled, not disabled: a disabled button takes no focus, so its
      // tooltip could never tell a keyboard user why it is off.
      expect(tab).not.toBeDisabled();
      fireEvent.click(tab);
    }
    expect(onBrowseModeChange).not.toHaveBeenCalled();
    expect(directoriesTab).not.toHaveAttribute("aria-disabled");
    expect(directoriesTab).toHaveAttribute("aria-selected", "true");

    // Each card keeps its description and says why the lens is off, where
    // its way to the lens would be.
    const updatedTab = within(tablist).getByRole("tab", { name: "Updated" });
    fireEvent.focus(updatedTab);
    const updatedCard = await screen.findByRole("tooltip");
    expect(updatedCard.querySelector(".attention-card__caption"))
      .toHaveTextContent("All threads, most recently updated first");
    expect(updatedCard.querySelector(".attention-card__footer")).toHaveTextContent("No threads yet");
    expect(within(updatedCard).queryByRole("button")).toBeNull();
    fireEvent.blur(updatedTab);

    const attentionTab = within(tablist).getByRole("tab", { name: /^Attention/ });
    fireEvent.focus(attentionTab);
    expect((await screen.findByRole("tooltip")).querySelector(".attention-card__footer"))
      .toHaveTextContent("No threads yet");
  });

  describe("start actions at the end of the thread list", () => {
    function renderStartActions(props: Partial<ComponentProps<typeof Sidebar>> = {}) {
      const onCreateThreadWithoutDirectory = vi.fn(async () => undefined);
      const onAddProjectDirectory = vi.fn(async () => undefined);
      render(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={[]}
          inboxThreads={[]}
          loading={false}
          creatingThread={undefined}
          threads={[]}
          threadLensesEmpty
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onCreateThreadWithoutDirectory={onCreateThreadWithoutDirectory}
          onAddProjectDirectory={onAddProjectDirectory}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          {...props}
        />
      );
      return { onCreateThreadWithoutDirectory, onAddProjectDirectory };
    }

    it("offers Start Chat and Add Project Folder under the empty state", () => {
      const { onCreateThreadWithoutDirectory, onAddProjectDirectory } = renderStartActions();

      const startChat = screen.getByRole("button", { name: "New scratch thread" });
      const addFolder = screen.getByRole("button", { name: "Add Project Folder" });
      expect(
        screen.getByText("No threads yet.").compareDocumentPosition(startChat)
          & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // The next step leads while nothing exists yet.
      expect(startChat.closest(".sidebar-start-actions")).toHaveClass("sidebar-start-actions--lead");

      fireEvent.click(startChat);
      expect(onCreateThreadWithoutDirectory).toHaveBeenCalledTimes(1);
      fireEvent.click(addFolder);
      expect(onAddProjectDirectory).toHaveBeenCalledTimes(1);
    });

    it("follows the last row once threads exist", () => {
      renderStartActions({
        browseMode: "inbox",
        directories,
        inboxThreads: [sharedThread],
        threads: [sharedThread],
        threadLensesEmpty: false,
      });

      const row = screen.getByRole("button", { name: /^Cross-project cleanup/ });
      const startChat = screen.getByRole("button", { name: "New scratch thread" });
      expect(row.compareDocumentPosition(startChat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(startChat.closest(".sidebar-start-actions")).not.toHaveClass("sidebar-start-actions--lead");
      // In the scrolling lane, so it scrolls with the rows, but not in the
      // thread list, so it is not counted as a thread.
      expect(startChat.closest(".sidebar-list--dense")).not.toBeNull();
      expect(startChat.closest('[role="list"]')).toBeNull();
      // The lane already pads the rows; the list inside it must not pad them
      // again, or every lens's first row drops 12px.
      expect(row.closest('[role="list"]')).toHaveClass("sidebar-list--compact");
    });

    it("stays out of the way until a provider can start a chat", () => {
      renderStartActions({ backends: backends.map((backend) => ({ ...backend, available: false })) });

      expect(screen.queryByRole("button", { name: "New scratch thread" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add Project Folder" })).not.toBeInTheDocument();
    });

    it("waits for the list to load", () => {
      renderStartActions({ loading: true });

      expect(screen.queryByRole("button", { name: "New scratch thread" })).not.toBeInTheDocument();
    });

    it("holds each action while it is already in flight", () => {
      const { onCreateThreadWithoutDirectory, onAddProjectDirectory } = renderStartActions({
        addingProjectDirectory: true,
        creatingThread: { backend: "codex", executionMode: "default" },
      });

      const startChat = screen.getByRole("button", { name: "New scratch thread" });
      const addFolder = screen.getByRole("button", { name: "Adding Project Folder…" });
      for (const button of [startChat, addFolder]) {
        expect(button).toHaveAttribute("aria-disabled", "true");
        expect(button).not.toBeDisabled();
        fireEvent.click(button);
      }
      expect(onCreateThreadWithoutDirectory).not.toHaveBeenCalled();
      expect(onAddProjectDirectory).not.toHaveBeenCalled();
    });
  });

  it("reveals the New Thread flyout on hover when a directory is in context", async () => {
    const onAddProjectDirectory = vi.fn(async () => undefined);
    const onCreateThread = vi.fn(async () => undefined);
    const onCreateThreadWithoutDirectory = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        newThreadDirectoryLabel="PwrAgnt"
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onAddProjectDirectory={onAddProjectDirectory}
        onBrowseModeChange={() => undefined}
        onCreateThread={onCreateThread}
        onCreateThreadWithoutDirectory={onCreateThreadWithoutDirectory}
        onOpenAutomations={() => undefined}
        onOpenLaunchpad={async () => undefined}
        onOpenSettings={() => undefined}
        onSelectThread={() => undefined}
      />
    );

    const newThreadButton = screen.getByRole("button", { name: "New thread" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.mouseEnter(newThreadButton.parentElement as HTMLElement);
    await screen.findByRole("menuitem", { name: "New chat in PwrAgnt" });

    fireEvent.click(
      screen.getByRole("menuitem", { name: "New scratch thread" })
    );
    expect(onCreateThreadWithoutDirectory).toHaveBeenCalledTimes(1);
    expect(onCreateThread).not.toHaveBeenCalled();

    fireEvent.mouseEnter(newThreadButton.parentElement as HTMLElement);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "New chat in PwrAgnt" })
    );
    expect(onCreateThread).toHaveBeenCalledTimes(1);

    fireEvent.mouseEnter(newThreadButton.parentElement as HTMLElement);
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: "Add a Project Directory…",
      }),
    );
    expect(onAddProjectDirectory).toHaveBeenCalledTimes(1);
  });

  it("groups sub-threads under their parent and persists collapse clicks", async () => {
    const childThread = {
      ...sharedThread,
      id: "thread-review",
      title: "Adversarial review",
      parentThreadId: sharedThread.id,
      updatedAt: sharedThread.updatedAt + 1,
    };
    const onSetSubthreadsCollapsed = vi.fn(async () => undefined);

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[childThread, sharedThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[childThread, sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetSubthreadsCollapsed={onSetSubthreadsCollapsed}
      />,
    );

    expect(container.querySelector(".subthread-list")).not.toBeNull();
    expect(screen.getByRole("button", { name: /^Cross-project cleanup/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Adversarial review" })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Collapse sub-threads for Cross-project cleanup",
        }),
      );
    });
    expect(onSetSubthreadsCollapsed).toHaveBeenCalledWith(sharedThread, true);
  });

  it("indents a grandchild deeper than the child it renders beside", () => {
    const childThread = {
      ...sharedThread,
      id: "thread-review",
      title: "Adversarial review",
      parentThreadId: sharedThread.id,
      updatedAt: sharedThread.updatedAt + 1,
    };
    const grandchildThread = {
      ...sharedThread,
      id: "thread-followup",
      title: "Follow-up",
      parentThreadId: childThread.id,
      updatedAt: sharedThread.updatedAt + 2,
    };
    const threads = [grandchildThread, childThread, sharedThread];

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={threads}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const rowShell = (title: string): HTMLElement => {
      const shell = screen
        .getByRole("button", { name: title })
        .closest(".thread-row-shell");
      expect(shell).not.toBeNull();
      return shell as HTMLElement;
    };

    // Both rows sit in the same flat tray, so the indent is the only thing
    // that says the follow-up hangs off the review rather than beside it.
    expect(container.querySelectorAll(".subthread-list")).toHaveLength(1);
    expect(
      rowShell("Adversarial review").style.getPropertyValue(
        "--thread-row-nested-depth",
      ),
    ).toBe("");
    expect(
      rowShell("Follow-up").style.getPropertyValue("--thread-row-nested-depth"),
    ).toBe("2");
  });

  it("groups same-owner remote sub-threads and submits their drag order", async () => {
    const target = { scope: "remote" as const, instanceId: "remote-owner" };
    const remoteParent: NavigationThreadSummary = {
      ...sharedThread,
      id: "remote-parent",
      title: "Remote parent",
      subthreadOrder: ["remote-child-a", "remote-child-b"],
      federation: {
        capabilities: ["thread_grouping"],
        instanceLabel: "Remote owner",
        ref: {
          backend: "codex",
          target,
          threadId: "remote-parent",
        },
      },
    };
    const remoteChildA: NavigationThreadSummary = {
      ...sharedThread,
      id: "remote-child-a",
      title: "Remote child A",
      parentThreadBackend: "codex",
      parentThreadId: remoteParent.id,
      federation: {
        instanceLabel: "Remote owner",
        ref: {
          backend: "codex",
          target,
          threadId: "remote-child-a",
        },
      },
    };
    const remoteChildB: NavigationThreadSummary = {
      ...remoteChildA,
      id: "remote-child-b",
      title: "Remote child B",
      federation: {
        instanceLabel: "Remote owner",
        ref: {
          backend: "codex",
          target,
          threadId: "remote-child-b",
        },
      },
    };
    const onUpdateSubthreadOrder = vi.fn(async () => undefined);

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        inboxThreads={[remoteChildA, remoteChildB, remoteParent]}
        loading={false}
        selectedItemKey="remote:remote-owner:codex:remote-parent"
        threads={[remoteChildA, remoteChildB, remoteParent]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onUpdateSubthreadOrder={onUpdateSubthreadOrder}
      />,
    );

    expect(container.querySelector(".subthread-list")).toContainElement(
      threadCard(screen.getByRole("button", { name: "Remote child A" })),
    );
    const tray = container.querySelector<HTMLElement>(".subthread-list")!;
    const source = screen.getByRole("button", { name: "Remote child A" })
      .closest<HTMLElement>(".thread-row-shell")!;
    const targetRow = screen.getByRole("button", { name: "Remote child B" })
      .closest<HTMLElement>(".thread-row-shell")!;
    mockElementRect(tray, 0, 200);
    mockElementRect(source, 0, 100);
    mockElementRect(targetRow, 100, 100);

    startThreadPinPointerDrag(source, { x: 50, y: 50 });
    moveThreadPinPointer({ x: 50, y: 180 });
    // The held card is the tilted pointer preview, not a native drag image.
    expect(document.body.querySelector(".thread-row--drag-image")).not.toBeNull();
    await waitFor(() => expect(targetRow).toHaveClass("is-drop-target-after"));
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 180 });
    });

    expect(document.body.querySelector(".thread-row--drag-image")).toBeNull();
    expect(onUpdateSubthreadOrder).toHaveBeenCalledWith(remoteParent, {
      threadId: "remote-child-a", anchorThreadId: "remote-child-b", placement: "after",
    });
  });

  it("drags a Claude sub-thread among its Codex siblings, past a grandchild's subtree", async () => {
    const parent: NavigationThreadSummary = {
      ...sharedThread,
      id: "game-plan",
      title: "Game plan",
      subthreadOrder: ["gondola", "steam", "design"],
    };
    const child = (source: "codex" | "claude", id: string, title: string, parentId = parent.id) => ({
      ...sharedThread,
      source,
      id,
      title,
      parentThreadBackend: parentId === parent.id ? "codex" as const : source,
      parentThreadId: parentId,
    });
    const gondola = child("codex", "gondola", "Gondola materials");
    const steam = child("codex", "steam", "Steam locomotive");
    const smokestack = child("codex", "smokestack", "Smokestack pass", "steam");
    const design = child("claude", "design", "Use Claude Design");
    const threads = [parent, gondola, steam, smokestack, design];
    const onUpdateSubthreadOrder = vi.fn(async () => undefined);

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        inboxThreads={threads}
        loading={false}
        selectedItemKey={undefined}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onUpdateSubthreadOrder={onUpdateSubthreadOrder}
      />,
    );

    const tray = container.querySelector<HTMLElement>(".subthread-list")!;
    const shell = (name: string) => screen.getByRole("button", { name }).closest<HTMLElement>(".thread-row-shell")!;
    expect(shell("Smokestack pass")).toHaveAttribute("data-nested-depth", "2");
    expect(shell("Smokestack pass")).not.toHaveClass("is-draggable");
    expect(shell("Use Claude Design")).toHaveClass("is-draggable");
    mockElementRect(tray, 0, 160);
    mockElementRect(shell("Gondola materials"), 0, 40);
    mockElementRect(shell("Steam locomotive"), 40, 40);
    mockElementRect(shell("Smokestack pass"), 80, 40);
    mockElementRect(shell("Use Claude Design"), 120, 40);

    startThreadPinPointerDrag(shell("Use Claude Design"), { x: 50, y: 140 });
    // Over the grandchild: the drop lands after Steam's whole subtree, which
    // is where the Claude child already is.
    moveThreadPinPointer({ x: 50, y: 95 });
    await waitFor(() => expect(document.querySelector(".thread-row--drag-image")).not.toBeNull());
    expect(tray.querySelector(".is-drop-target-before, .is-drop-target-after")).toBeNull();
    // Above Steam's midpoint: before Steam.
    moveThreadPinPointer({ x: 50, y: 50 });
    await waitFor(() => expect(shell("Steam locomotive")).toHaveClass("is-drop-target-before"));
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 50 });
    });

    expect(onUpdateSubthreadOrder).toHaveBeenCalledWith(parent, {
      threadId: "design", anchorThreadId: "steam", placement: "before",
    });
  });

  it("nests a top-level thread dropped on another row and opens that row's closed tray", async () => {
    const loose = { ...sharedThread, id: "loose", title: "Loose thread" };
    const target = { ...sharedThread, id: "target", title: "Target thread", subthreadsCollapsed: true };
    const threads = [loose, target];
    const onSetThreadParent = vi.fn(async () => undefined);
    const onSetSubthreadsCollapsed = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        inboxThreads={threads}
        loading={false}
        selectedItemKey={undefined}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadParent={onSetThreadParent}
        onSetSubthreadsCollapsed={onSetSubthreadsCollapsed}
      />,
    );

    const shell = (name: string) => screen.getByRole("button", { name }).closest<HTMLElement>(".thread-row-shell")!;
    expect(shell("Loose thread")).toHaveClass("is-draggable");
    mockElementRect(shell("Loose thread"), 0, 40);
    mockElementRect(shell("Target thread"), 40, 40);

    startThreadPinPointerDrag(shell("Loose thread"), { x: 50, y: 20 });
    moveThreadPinPointer({ x: 50, y: 70 });
    await waitFor(() => expect(shell("Target thread")).toHaveClass("is-drop-target-inside"));
    expect(document.querySelector(".thread-row--drag-image")?.textContent).toContain("Make sub-thread");
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 70 });
    });

    expect(onSetThreadParent).toHaveBeenCalledWith(loose, "target", "codex", true);
    expect(onSetSubthreadsCollapsed).toHaveBeenCalledWith(target, false);
    expect(shell("Target thread")).not.toHaveClass("is-drop-target-inside");
  });

  it.each(["top", "bottom"] as const)("hit-tests a stationary nesting drag through the former %s dock", async (edge) => {
    const loose = { ...sharedThread, id: "loose", title: "Loose thread" };
    const target = { ...sharedThread, id: "target", title: "Target thread" };
    const selected = { ...sharedThread, id: "selected", title: "Selected thread" };
    const threads = [loose, target, selected];
    const selectedKey = threadSummaryIdentityKey(selected);
    const targetY = edge === "top" ? 125 : 475;
    const onSetThreadParent = vi.fn(async () => undefined);
    const rect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.matches(".sidebar__scroll-region, .sidebar-list--dense")) return new DOMRect(0, 100, 300, 400);
      if (this.matches(".thread-row") && this.parentElement?.dataset.threadKey === selectedKey) {
        return new DOMRect(0, edge === "top" ? 0 : 550, 300, 40);
      }
      return rect.call(this);
    });
    // Hold layout delivery until after the first drag hit test.
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const previousHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    try {
      const { container } = render(
        <Sidebar
          backends={backends}
          browseMode="recents"
          directories={[]}
          inboxThreads={threads}
          loading={false}
          selectedItemKey={selectedKey}
          threads={threads}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          onSetThreadParent={onSetThreadParent}
        />,
      );
      const dock = screen.getByTestId("selected-thread-dock");
      expect(dock).toHaveAttribute("data-edge", edge);
      const row = screen.getByRole("button", { name: "Target thread" }).closest(".thread-row-shell")!;
      const source = screen.getByRole("button", { name: "Loose thread" }).closest(".thread-row-shell")!;
      mockElementRect(source, 200, 40);
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: () => dock.isConnected ? dock : row,
      });

      fireEvent.scroll(container.querySelector(".sidebar__scroll-region > .sidebar-list--dense")!);
      startThreadPinPointerDrag(source, { x: 50, y: 220 });
      moveThreadPinPointer({ x: 50, y: targetY });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(row).toHaveClass("is-drop-target-inside");
      expect(document.querySelector(".thread-row__drop-label")).toHaveTextContent("Make sub-thread");
      await act(async () => {
        releaseThreadPinPointer({ x: 50, y: targetY });
      });
      expect(onSetThreadParent).toHaveBeenCalledWith(loose, "target", "codex", true);
    } finally {
      if (previousHitTest) Object.defineProperty(document, "elementFromPoint", previousHitTest);
      else Reflect.deleteProperty(document, "elementFromPoint");
      vi.unstubAllGlobals();
    }
  });

  it("moves a sole sub-thread to another row but never under its own parent or its own sub-thread", async () => {
    const parent = { ...sharedThread, id: "parent", title: "First parent" };
    const child = { ...sharedThread, id: "child", title: "Only child", parentThreadId: "parent",
      parentThreadBackend: "codex" as const };
    const grandchild = { ...sharedThread, id: "grandchild", title: "Grandchild", parentThreadId: "child",
      parentThreadBackend: "codex" as const };
    const other = { ...sharedThread, id: "other", title: "Other root" };
    const threads = [parent, child, grandchild, other];
    const onSetThreadParent = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        inboxThreads={threads}
        loading={false}
        selectedItemKey={undefined}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadParent={onSetThreadParent}
      />,
    );

    const shell = (name: string) => screen.getByRole("button", { name }).closest<HTMLElement>(".thread-row-shell")!;
    expect(shell("Only child")).toHaveClass("is-draggable");
    const tray = shell("Only child").closest<HTMLElement>("[data-subthread-tray]")!;
    mockElementRect(shell("First parent"), 0, 40);
    mockElementRect(tray, 40, 80);
    mockElementRect(shell("Only child"), 40, 40);
    mockElementRect(shell("Grandchild"), 80, 40);
    mockElementRect(shell("Other root"), 200, 40);

    startThreadPinPointerDrag(shell("Only child"), { x: 50, y: 60 });
    // Its own parent: already there. Its own sub-thread: a loop.
    moveThreadPinPointer({ x: 50, y: 20 });
    await waitFor(() => expect(document.querySelector(".thread-row--drag-image")).not.toBeNull());
    expect(document.querySelector(".is-drop-target-inside")).toBeNull();
    moveThreadPinPointer({ x: 50, y: 100 });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(document.querySelector(".is-drop-target-inside")).toBeNull();
    moveThreadPinPointer({ x: 50, y: 220 });
    await waitFor(() => expect(shell("Other root")).toHaveClass("is-drop-target-inside"));
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 220 });
    });

    expect(onSetThreadParent).toHaveBeenCalledTimes(1);
    expect(onSetThreadParent).toHaveBeenCalledWith(child, "other", "codex", true);
  });

  it("keeps a peer's promoted unread child when a local same-ID parent is settled", () => {
    const child: NavigationThreadSummary = { ...sharedThread, id: "peer-child", title: "Peer review",
      parentThreadId: sharedThread.id, federation: { instanceLabel: "Peer", peerStatus: "connected",
        ref: { backend: "codex", threadId: "peer-child", target: { scope: "remote", instanceId: "peer" } } } };
    const localParent = { ...sharedThread, settledAt: 10 };
    render(<Sidebar backends={backends} browseMode="attention" directories={directories}
      inboxThreads={[child]} threads={[child, localParent]} loading={false} onSelectThread={() => undefined}
      onBrowseModeChange={() => undefined} onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />);
    expect(screen.getByRole("button", { name: "Peer review" })).toBeInTheDocument();
  });

  it("does not expose sub-thread disclosure controls for an older remote peer", () => {
    const remoteParent: NavigationThreadSummary = {
      ...sharedThread,
      federation: {
        capabilities: ["thread_navigation"],
        instanceLabel: "Older Mac",
        peerStatus: "connected",
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "older-peer" },
          threadId: sharedThread.id,
        },
      },
    };
    const childThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-review",
      title: "Adversarial review",
      parentThreadId: remoteParent.id,
      federation: { ...remoteParent.federation!, ref: { ...remoteParent.federation!.ref, threadId: "thread-review" } },
    };
    const onSetSubthreadsCollapsed = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[childThread, remoteParent]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[childThread, remoteParent]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetSubthreadsCollapsed={onSetSubthreadsCollapsed}
      />,
    );

    expect(
      screen.queryByRole("button", {
        name: "Collapse sub-threads for Cross-project cleanup",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Adversarial review" }),
    ).toBeInTheDocument();
  });

  it("groups a Codex child under its pinned ACP parent in Inbox", () => {
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "kimi-parent",
      title: "Federation migration parent",
      source: "acp:kimi",
      pinnedRank: "1024",
    };
    const childThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "codex-child",
      title: "Federation migration child",
      parentThreadId: parentThread.id,
    };

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[childThread, parentThread]}
        loading={false}
        selectedItemKey="codex:codex-child"
        threads={[childThread, parentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const childButton = screen.getByRole("button", {
      name: "Federation migration child",
    });
    expect(container.querySelector(".subthread-list")).toContainElement(
      threadCard(childButton),
    );
  });

  it("groups a Codex child under its pinned ACP parent in Directories", () => {
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "kimi-parent",
      title: "Federation directory parent",
      source: "acp:kimi",
      pinnedRank: "1024",
    };
    const childThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "codex-child",
      title: "Federation directory child",
      parentThreadId: parentThread.id,
    };
    const directory: NavigationDirectorySummary = {
      ...directories[0]!,
      threadKeys: ["acp:kimi:kimi-parent", "codex:codex-child"],
    };

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directory]}
        inboxThreads={[childThread, parentThread]}
        loading={false}
        selectedItemKey="codex:codex-child"
        threads={[childThread, parentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const childButton = screen.getByRole("button", {
      name: "Federation directory child",
    });
    expect(container.querySelector(".subthread-list")).toContainElement(
      threadCard(childButton),
    );
  });

  it("renders a grandchild in its top-level ancestor's tray in Directories", () => {
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "top-parent",
      title: "Directory parent",
      pinnedRank: "1024",
    };
    const childThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "mid-child",
      title: "Directory child",
      parentThreadId: parentThread.id,
      parentThreadBackend: "codex",
    };
    const grandchildThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "leaf-grandchild",
      title: "Directory grandchild",
      parentThreadId: childThread.id,
      parentThreadBackend: "codex",
    };
    const directory: NavigationDirectorySummary = {
      ...directories[0]!,
      threadKeys: ["codex:top-parent", "codex:mid-child", "codex:leaf-grandchild"],
    };
    const threads = [grandchildThread, childThread, parentThread];

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directory]}
        inboxThreads={threads}
        loading={false}
        selectedItemKey="codex:top-parent"
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The sidebar renders one nesting level, so the grandchild has to live in
    // its top-level ancestor's tray — directly after the child that owns it,
    // and indented one step deeper. Dropping it instead is the bug this
    // flattening exists to prevent.
    const trays = container.querySelectorAll(".subthread-list");
    expect(trays).toHaveLength(1);
    const tray = trays[0] as HTMLElement;
    expect(tray.querySelectorAll(".thread-row-shell")).toHaveLength(2);
    expect(within(tray).getByRole("button", { name: "Directory child" }))
      .toBeInTheDocument();
    const grandchildButton = within(tray).getByRole("button", {
      name: "Directory grandchild",
    });
    // Depth-first: the grandchild follows the child that owns it.
    expect(
      within(tray).getByRole("button", { name: "Directory child" })
        .compareDocumentPosition(grandchildButton)
      & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The depth custom property lives on the shell, which is what the
    // `.thread-row-shell--nested` padding rule reads.
    const grandchildShell = grandchildButton.closest(".thread-row-shell");
    expect(
      (grandchildShell as HTMLElement).style.getPropertyValue(
        "--thread-row-nested-depth",
      ),
    ).toBe("2");
  });

  it("keeps native Codex workers in an on-demand sub-agent disclosure", () => {
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: { openSubAgentTranscriptWindow },
    });
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-native-parent",
      title: "Coordinate the launch",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "pwr_remote" },
          threadId: "thread-native-parent",
        },
        instanceLabel: "Remote fixture",
        peerStatus: "connected",
      },
      codexNativeSubAgents: [
        {
          threadId: "thread-native-worker",
          title: "Investigate the launch plan",
          depth: 1,
          agentNickname: "launch-scout",
          agentRole: "researcher",
          threadStatus: "idle",
        },
        {
          threadId: "thread-native-worker-child",
          title: "Verify the source links",
          depth: 2,
          agentNickname: "link-checker",
          agentRole: "reviewer",
          threadStatus: "active",
        },
        {
          threadId: "thread-native-worker-not-loaded",
          title: "Review the archived brief",
          depth: 1,
          agentNickname: "archive-scout",
          agentRole: "researcher",
          threadStatus: "notLoaded",
        },
      ],
    };
    const renderSidebar = (thread: NavigationThreadSummary) => (
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[thread]}
        loading={false}
        selectedItemKey="codex:thread-native-parent"
        threads={[thread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const { container } = render(renderSidebar(parentThread));

    expect(screen.getByRole("button", { name: "Coordinate the launch" })).toBeInTheDocument();
    expect(screen.queryByText("launch-scout")).not.toBeInTheDocument();

    const nativeSubAgentsToggle = screen.getByRole("button", {
      name: "Expand 3 native Codex sub-agents for Coordinate the launch",
    });
    expect(screen.queryByText("launch-scout")).not.toBeInTheDocument();

    fireEvent.click(nativeSubAgentsToggle);

    expect(container.querySelectorAll(".native-subagents__list")).toHaveLength(1);
    expect(container.querySelectorAll(".native-subagents__agent")).toHaveLength(3);
    // A list holds only list items; status lines sit beside it.
    const workerList = screen.getByRole("list", {
      name: "Native Codex sub-agents for Coordinate the launch",
    });
    expect(within(workerList).getAllByRole("listitem")).toHaveLength(3);
    expect(workerList.querySelector("p")).toBeNull();
    // The rows from the navigation summary are already drawn.
    expect(screen.queryByText("Loading sub-agents…")).not.toBeInTheDocument();
    expect(container.querySelectorAll(".native-subagents__status")).toHaveLength(1);
    expect(screen.getByLabelText("Working")).toBeInTheDocument();
    expect(screen.queryByLabelText("Idle")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Not loaded")).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open transcript for link-checker" }),
    );
    expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: {
        scope: "remote",
        instanceId: "pwr_remote",
      },
      threadId: "thread-native-worker-child",
      title: "link-checker",
    });

    delete (window as Window & { pwragent?: unknown }).pwragent;
  });

  it("names Claude's own sub-agents by their task and opens each one's transcript", () => {
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: { openSubAgentTranscriptWindow },
    });
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      source: "claude",
      id: "thread-claude-parent",
      title: "Audit the router",
      codexNativeSubAgents: [
        {
          threadId: "claude-native:agent-1",
          title: "Cluster: rules & matching",
          agentNickname: "general-purpose",
          threadStatus: "active",
        },
        {
          threadId: "claude-native:agent-2",
          title: "Cluster: browser launch",
          agentNickname: "Explore",
          threadStatus: "idle",
        },
      ],
    };
    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[parentThread]}
        loading={false}
        selectedItemKey="claude:thread-claude-parent"
        threads={[parentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Expand 2 Claude sub-agents for Audit the router" }));

    const workerList = screen.getByRole("list", { name: "Claude sub-agents for Audit the router" });
    expect(within(workerList).getAllByRole("listitem")).toHaveLength(2);
    expect(container.querySelectorAll(".native-subagents__agent")).toHaveLength(2);
    expect(screen.getByText("1 working")).toBeInTheDocument();
    // Claude's agent type is the same for most sub-agents, so a row names its
    // task, and shows the type only when it tells the row apart.
    expect(within(workerList).queryByText("general-purpose")).not.toBeInTheDocument();
    expect(within(workerList).getByText("Explore")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open transcript for Cluster: rules & matching" }));
    // A Claude sub-agent is a task in the parent's session, so its transcript
    // is read by the parent thread and the task id.
    expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith({
      backend: "claude",
      federationTarget: undefined,
      threadId: "claude-subagent:thread-claude-parent:agent-1",
      title: "Cluster: rules & matching",
    });
    expect(screen.getByRole("button", { name: "Open transcript for Cluster: browser launch" })).toBeInTheDocument();

    delete (window as Window & { pwragent?: unknown }).pwragent;
  });

  it("shows what a working Claude sub-agent is doing, muted under its name, while it works", () => {
    resetSubAgentActivityStore();
    let deliver: ((event: AgentEvent) => void) | undefined;
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        openSubAgentTranscriptWindow: vi.fn(async () => ({ opened: true })),
        onAgentEvent: (callback: (event: AgentEvent) => void) => {
          deliver = callback;
          return () => undefined;
        },
      },
    });
    const publish = (activities: { monitorId: string; activity: string }[], cleared?: string[]) => act(() => {
      deliver?.({ backend: "claude", notification: {
        method: "thread/subAgentActivity/updated",
        params: { threadId: "thread-claude-parent", activities, ...(cleared ? { cleared } : {}) },
      } });
    });
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      source: "claude",
      id: "thread-claude-parent",
      title: "Audit the router",
      codexNativeSubAgents: [
        { threadId: "claude-native:agent-1", title: "Cluster: rules & matching", threadStatus: "active" },
        { threadId: "claude-native:agent-2", title: "Cluster: browser launch", threadStatus: "idle" },
      ],
    };
    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[parentThread]}
        loading={false}
        selectedItemKey="claude:thread-claude-parent"
        threads={[parentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand 2 Claude sub-agents for Audit the router" }));
    expect(container.querySelector(".native-subagents__agent-activity")).toBeNull();

    publish([
      { monitorId: "claude-native:agent-1", activity: "Reading /Users/operator/repo/src/router/rules.ts" },
      // A row that is not working shows no line, even one still published.
      { monitorId: "claude-native:agent-2", activity: "Running npm test" },
    ]);
    const working = screen.getByRole("button", { name: "Open transcript for Cluster: rules & matching" });
    expect(working).toHaveAccessibleDescription("Reading /Users/operator/repo/src/router/rules.ts");
    // A line naming a path keeps its end whole, and its middle can give way.
    expect(working.querySelector(".sub-agent-activity__tail")?.textContent).toBe("rc/router/rules.ts");
    const idle = screen.getByRole("button", { name: "Open transcript for Cluster: browser launch" });
    expect(idle).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText("Running npm test")).not.toBeInTheDocument();

    // A cleared line is the sub-agent doing nothing now.
    publish([], ["claude-native:agent-1", "claude-native:agent-2"]);
    expect(container.querySelector(".native-subagents__agent-activity")).toBeNull();
    expect(working).not.toHaveAttribute("aria-describedby");

    resetSubAgentActivityStore();
    delete (window as Window & { pwragent?: unknown }).pwragent;
  });

  it("shows a working Codex worker's line, published under its card id", () => {
    resetSubAgentActivityStore();
    let deliver: ((event: AgentEvent) => void) | undefined;
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        openSubAgentTranscriptWindow: vi.fn(async () => ({ opened: true })),
        onAgentEvent: (callback: (event: AgentEvent) => void) => {
          deliver = callback;
          return () => undefined;
        },
      },
    });
    // A Codex row names the worker thread; its card is `codex-native:<thread>`.
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      source: "codex",
      id: "thread-codex-parent",
      title: "Inspect the folder",
      codexNativeSubAgents: [{ threadId: "worker-inspect", title: "folder_inspector", agentNickname: "folder_inspector", threadStatus: "active" }],
    };
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[parentThread]}
        loading={false}
        selectedItemKey="codex:thread-codex-parent"
        threads={[parentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand 1 native Codex sub-agents for Inspect the folder" }));
    act(() => {
      deliver?.({ backend: "codex", notification: { method: "thread/subAgentActivity/updated",
        params: { threadId: "thread-codex-parent", activities: [{ monitorId: "codex-native:worker-inspect", activity: "Reading notes.txt" }] } } });
    });
    expect(screen.getByRole("button", { name: "Open transcript for folder_inspector" }))
      .toHaveAccessibleDescription("Reading notes.txt");

    resetSubAgentActivityStore();
    delete (window as Window & { pwragent?: unknown }).pwragent;
  });

  it("shows a nested Antigravity Sub-agents disclosure under a child thread from navigation counts alone", async () => {
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      source: "acp:antigravity",
      id: "thread-ag-parent",
      title: "Audit transcript & UX",
    };
    const childThread = {
      ...sharedThread,
      source: "acp:antigravity" as const,
      id: "thread-ag-child",
      title: "Audit: Transcript UX & Activity Cards",
      parentThreadId: "thread-ag-parent",
      parentThreadBackend: "acp:antigravity" as const,
      // Paged navigation rows omit `codexNativeSubAgents` until the disclosure
      // expands and lazy-loads detail, carrying only count + presence.
      nativeSubAgentGroupPresent: true,
      nativeSubAgentCount: 2,
      codexNativeSubAgents: undefined,
    };
    const getNavigationSelectedDetail = vi.fn(async () => ({
      protocol: 2 as const,
      revision: "rev-ag-1",
      ref: {
        backend: "acp:antigravity" as const,
        threadId: "thread-ag-child",
      },
      thread: {
        ...childThread,
        codexNativeSubAgents: [
          {
            threadId: "acp-native:call_1",
            title: "PwrAgent Transcript Auditor",
            agentNickname: "PwrAgent Transcript Auditor",
            agentRole: "research",
            threadStatus: "active" as const,
          },
          {
            threadId: "acp-native:call_2",
            title: "t3code Transcript Auditor",
            agentNickname: "t3code Transcript Auditor",
            agentRole: "research",
            threadStatus: "idle" as const,
          },
        ],
      },
    }));
    const openSubAgentTranscriptWindow = vi.fn();
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: { getNavigationSelectedDetail, openSubAgentTranscriptWindow },
    });
    try {
      const directory: NavigationDirectorySummary = {
        ...directories[0]!,
        threadKeys: [
          "acp:antigravity:thread-ag-parent",
          "acp:antigravity:thread-ag-child",
        ],
      };
      const { rerender } = render(
        <Sidebar
          backends={backends}
          browseMode="inbox"
          directories={[directory]}
          inboxThreads={[parentThread, childThread]}
          loading={false}
          selectedItemKey="acp:antigravity:thread-ag-child"
          threads={[parentThread, childThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      const toggle = screen.getByRole("button", {
        name: "Expand 2 Antigravity sub-agents for Audit: Transcript UX & Activity Cards",
      });
      fireEvent.click(toggle);

      const workerList = await screen.findByRole("list", {
        name: "Antigravity sub-agents for Audit: Transcript UX & Activity Cards",
      });
      expect(within(workerList).getAllByRole("listitem")).toHaveLength(2);
      expect(within(workerList).getByText("PwrAgent Transcript Auditor")).toBeInTheDocument();
      expect(within(workerList).getByText("t3code Transcript Auditor")).toBeInTheDocument();
      expect(within(workerList).getAllByText("research")).toHaveLength(2);
      fireEvent.click(within(workerList).getByRole("button", { name: "Open transcript for PwrAgent Transcript Auditor" }));
      expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith(expect.objectContaining({
        backend: "acp:antigravity",
        threadId: "antigravity-subagent:thread-ag-child:call_1",
        title: "PwrAgent Transcript Auditor",
      }));

      // Also verify the Directories lens renders the same nested disclosure on child rows.
      rerender(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={[directory]}
          inboxThreads={[parentThread, childThread]}
          loading={false}
          selectedItemKey="acp:antigravity:thread-ag-child"
          threads={[parentThread, childThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );
      expect(screen.getByRole("button", {
        name: "Expand 2 Antigravity sub-agents for Audit: Transcript UX & Activity Cards",
      })).toBeInTheDocument();
    } finally {
      delete (window as Window & { pwragent?: unknown }).pwragent;
    }
  });

  it("keeps native Codex workers out of directory thread rows", () => {
    const parentThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-directory-native-parent",
      title: "Coordinate the directory launch",
      codexNativeSubAgents: [
        {
          threadId: "thread-directory-native-worker",
          title: "Inspect the directory plan",
          depth: 1,
          agentNickname: "directory-scout",
          threadStatus: "idle",
        },
      ],
    };
    const directory: NavigationDirectorySummary = {
      ...directories[0]!,
      threadKeys: ["codex:thread-directory-native-parent"],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directory]}
        inboxThreads={[parentThread]}
        loading={false}
        selectedItemKey="codex:thread-directory-native-parent"
        threads={[parentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: "Expand 1 native Codex sub-agents for Coordinate the directory launch",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("directory-scout")).not.toBeInTheDocument();
  });

  it("puts a parent's sub-agents above its child rows in Inbox", () => {
    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[nativeChildThread, nativeParentThread]}
        loading={false}
        selectedItemKey="codex:thread-native-tray-parent"
        threads={[nativeChildThread, nativeParentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The parent owns the first slot of its own tray: a reader finds its
    // workers directly under the parent row, not after every child.
    expect(subthreadTrayItems(container)).toEqual([
      `sub-agents:${threadSummaryIdentityKey(nativeParentThread)}`,
      "thread:Review the rollout",
      `sub-agents(nested):${threadSummaryIdentityKey(nativeChildThread)}`,
    ]);
  });

  it("gives each child thread its own sub-agent group in Inbox", () => {
    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[nativeChildThread, nativeParentThread]}
        loading={false}
        selectedItemKey="codex:thread-native-tray-parent"
        threads={[nativeChildThread, nativeParentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(container.querySelectorAll(".native-subagents")).toHaveLength(2);

    // Each group expands independently and lists only its own workers. A
    // merged list would make a child's workers unfindable.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand 1 native Codex sub-agents for Coordinate the launch",
      }),
    );
    expect(screen.getByText("parent-scout")).toBeInTheDocument();
    expect(screen.queryByText("child-scout")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand 2 native Codex sub-agents for Review the rollout",
      }),
    );
    const childList = screen.getByRole("list", {
      name: "Native Codex sub-agents for Review the rollout",
    });
    expect(within(childList).getByText("child-scout")).toBeInTheDocument();
    expect(within(childList).getByText("child-summarizer")).toBeInTheDocument();
    expect(within(childList).queryByText("parent-scout")).not.toBeInTheDocument();
  });

  it("shows a child's sub-agents when the parent has none", () => {
    const parentWithoutSubAgents: NavigationThreadSummary = {
      ...nativeParentThread,
      codexNativeSubAgents: undefined,
    };
    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[nativeChildThread, parentWithoutSubAgents]}
        loading={false}
        selectedItemKey="codex:thread-native-tray-parent"
        threads={[nativeChildThread, parentWithoutSubAgents]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(subthreadTrayItems(container)).toEqual([
      "thread:Review the rollout",
      `sub-agents(nested):${threadSummaryIdentityKey(nativeChildThread)}`,
    ]);
  });

  it("keeps the parent's sub-agent group while its child threads are folded", () => {
    const collapsedParent: NavigationThreadSummary = {
      ...nativeParentThread,
      subthreadsCollapsed: true,
    };
    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[nativeChildThread, collapsedParent]}
        loading={false}
        selectedItemKey="codex:thread-native-tray-parent"
        threads={[nativeChildThread, collapsedParent]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The fold hides child threads only. The parent's Sub-agents line has its
    // own disclosure, so folding is not a second way to hide it. A child's
    // group hangs off the child row, so it goes away with the row.
    expect(subthreadTrayItems(container)).toEqual([
      `sub-agents:${threadSummaryIdentityKey(collapsedParent)}`,
    ]);
    expect(
      screen.queryByRole("button", { name: "Review the rollout" }),
    ).not.toBeInTheDocument();
  });

  it("puts a parent's sub-agents above its child rows in Directories", () => {
    const directory: NavigationDirectorySummary = {
      ...directories[0]!,
      threadKeys: [
        "codex:thread-native-tray-parent",
        "codex:thread-native-tray-child",
      ],
    };

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directory]}
        inboxThreads={[nativeChildThread, nativeParentThread]}
        loading={false}
        selectedItemKey="codex:thread-native-tray-parent"
        threads={[nativeChildThread, nativeParentThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(
      subthreadTrayItems(container, ".subthread-list--compact"),
    ).toEqual([
      `sub-agents:${threadSummaryIdentityKey(nativeParentThread)}`,
      "thread:Review the rollout",
      `sub-agents(nested):${threadSummaryIdentityKey(nativeChildThread)}`,
    ]);
  });

  it("keeps a child's sub-agents with it when it is unlinked from its parent", async () => {
    const onUnlinkThreads = vi.fn(async () => undefined);
    const renderSidebar = (threads: NavigationThreadSummary[]) => (
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={threads}
        loading={false}
        selectedItemKey="codex:thread-native-tray-child"
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onUnlinkThreads={onUnlinkThreads}
      />
    );
    const view = render(
      renderSidebar([nativeChildThread, nativeParentThread]),
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Review the rollout" }),
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Unlink from Parent" }),
      );
    });
    expect(onUnlinkThreads).toHaveBeenCalledWith([
      expect.objectContaining({ id: nativeChildThread.id }),
    ]);

    // The unlink promotes the child to the top level. Its workers belong to
    // it, not to the parent it left, so they move with it.
    const unlinkedChild: NavigationThreadSummary = {
      ...nativeChildThread,
      parentThreadBackend: undefined,
      parentThreadId: undefined,
    };
    view.rerender(renderSidebar([unlinkedChild, nativeParentThread]));

    expect(view.container.querySelectorAll(".native-subagents")).toHaveLength(2);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand 2 native Codex sub-agents for Review the rollout",
      }),
    );
    const childList = screen.getByRole("list", {
      name: "Native Codex sub-agents for Review the rollout",
    });
    expect(within(childList).getByText("child-scout")).toBeInTheDocument();
    expect(within(childList).getByText("child-summarizer")).toBeInTheDocument();

    // The former parent keeps only the workers it started.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand 1 native Codex sub-agents for Coordinate the launch",
      }),
    );
    const parentList = screen.getByRole("list", {
      name: "Native Codex sub-agents for Coordinate the launch",
    });
    expect(within(parentList).getByText("parent-scout")).toBeInTheDocument();
    expect(within(parentList).queryByText("child-scout")).not.toBeInTheDocument();
  });

  it("opens worktree sub-thread launchpads from the thread context menu", async () => {
    const onCreateSubthread = vi.fn(async () => undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Cross-project cleanup/ }));
    expect(screen.queryByRole("menuitem", { name: "Sub-thread in This Directory" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Sub-thread in Same Worktree" }));
    });

    expect(onCreateSubthread).toHaveBeenCalledWith(sharedThread, "same-worktree");
  });

  it("offers viewer-owned pin, pin removal, and copy actions for a remote-pinned row", async () => {
    const onRemoveRemoteThreadPin = vi.fn(async () => undefined);
    const onSetThreadPin = vi.fn(async () => undefined);
    const remotePinnedThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-remote",
      title: "Remote pinned thread",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-laptop" },
          threadId: "thread-remote",
        },
        instanceLabel: "Laptop",
        // Removal is a viewer-side delete: it must work while the owning
        // instance is unreachable.
        peerStatus: "disconnected",
        capabilities: [],
      },
    };
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[remotePinnedThread]}
        loading={false}
        selectedItemKey="codex:thread-remote"
        threads={[remotePinnedThread]}
        onArchiveThread={async () => undefined}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onRemoveRemoteThreadPin={onRemoveRemoteThreadPin}
        onRenameThread={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadPin={onSetThreadPin}
      />,
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Remote pinned thread" }),
    );

    // Owner-mutating actions are absent…
    expect(screen.queryByRole("menuitem", { name: "Archive Thread" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Rename Thread" })).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: /Sub-thread/ }),
    ).toBeNull();

    // …the VIEWER-owned pin is offered (rank lives on the pin row, never
    // the owner's list). Inbox gathers pins into its Pinned group, so the pin
    // settles through the group's reveal.
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Pinned" }));
    });
    expect(onSetThreadPin).toHaveBeenCalledWith(remotePinnedThread, true);

    // …and the viewer-side removal dispatches even while disconnected.
    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Remote pinned thread" }),
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: /Remove from My List/ }),
      );
    });
    expect(onRemoveRemoteThreadPin).toHaveBeenCalledWith(remotePinnedThread);
  });

  it.each([
    ["a local thread", undefined, true],
    ["a connected peer that takes Unbind", { peerStatus: "connected", capabilities: ["messaging_binding_revoke_v1", "turn_control"] }, true],
    ["an offline peer", { peerStatus: "disconnected", capabilities: ["messaging_binding_revoke_v1", "turn_control"] }, false],
    ["a peer that predates Unbind", { peerStatus: "connected", capabilities: ["turn_control"] }, false],
  ] as const)("offers Unbind from the platform for %s and hands the click to the host", async (_case, peer, offered) => {
    const onUnbindMessagingBinding = vi.fn(async () => undefined);
    const binding = { bindingId: "binding-1", platform: "telegram", conversationTitle: "Ops" } as never;
    const bound: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-bound",
      title: "Bound thread",
      messagingBindings: [binding],
      ...(peer ? {
        federation: {
          ref: { backend: "codex", target: { scope: "remote", instanceId: "peer-laptop" }, threadId: "thread-bound" },
          instanceLabel: "Laptop",
          peerStatus: peer.peerStatus,
          capabilities: [...peer.capabilities],
        },
      } : {}),
    };
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[bound]}
        loading={false}
        selectedItemKey="codex:thread-bound"
        threads={[bound]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onUnbindMessagingBinding={onUnbindMessagingBinding}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Bound thread" }));
    const item = screen.queryByRole("menuitem", { name: /^Unbind from Telegram/ });
    if (!offered) {
      expect(item).toBeNull();
      return;
    }
    await act(async () => {
      fireEvent.click(item!);
    });
    expect(onUnbindMessagingBinding).toHaveBeenCalledExactlyOnceWith(bound, binding);
  });

  it("does not offer removal for a child derived from a mounted parent", () => {
    const derivedChild: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-derived-child",
      title: "Derived remote child",
      parentThreadId: "thread-remote-root",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-mini" },
          threadId: "thread-derived-child",
        },
        instanceLabel: "Mac Mini",
        peerStatus: "connected",
        capabilities: [],
        derivedFromMountedParent: true,
      },
    };
    const mountedParent: NavigationThreadSummary = { ...derivedChild, id: "thread-remote-root", title: "Mounted root",
      parentThreadId: undefined, federation: { ...derivedChild.federation!,
        ref: { ...derivedChild.federation!.ref, threadId: "thread-remote-root" }, derivedFromMountedParent: false } };
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[derivedChild]}
        loading={false}
        selectedItemKey="codex:thread-derived-child"
        threads={[mountedParent, derivedChild]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onRemoveRemoteThreadPin={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Derived remote child" }),
    );

    expect(
      screen.queryByRole("menuitem", { name: /Remove from My List/ }),
    ).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Unlink from Parent" }),
    ).toBeNull();
  });

  it("offers owner-routed actions for a connected remote child", () => {
    const remoteBackends: BackendSummary[] = [{
      ...backends[0]!,
      capabilities: {
        ...backends[0]!.capabilities,
        forkThread: true,
      },
    }];
    const remoteChild: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-remote-child",
      title: "Remote child",
      inbox: { inInbox: false },
      parentThreadId: "thread-local-parent",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "local-instance",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-mini" },
          threadId: "thread-remote-child",
        },
        instanceLabel: "Mac Mini",
        peerStatus: "connected",
        capabilities: [
          "environment_actions",
          "launchpad_metadata",
          "thread_navigation",
          "turn_control",
        ],
      },
    };
    const parent: NavigationThreadSummary = { ...sharedThread, id: "thread-local-parent", title: "Parent",
      federation: { ...remoteChild.federation!, ref: { backend: "codex", threadId: "thread-local-parent",
        target: { scope: "remote", instanceId: "local-instance" } } } };
    render(
      <Sidebar
        backends={remoteBackends}
        remoteBackends={new Map([["peer-mini", remoteBackends]])}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[remoteChild]}
        loading={false}
        selectedItemKey="codex:thread-remote-child"
        threads={[parent, remoteChild]}
        onArchiveThread={async () => undefined}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={async () => undefined}
        onForkThread={async () => undefined}
        onMarkThreadUnread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onRenameThread={async () => undefined}
        onSelectThread={() => undefined}
        onUnlinkThreads={async () => undefined}
      />,
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Remote child" }),
    );

    expect(screen.getByRole("menuitem", {
      name: "Sub-thread in Same Worktree",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Fork into Same Worktree",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Unlink from Parent",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Rename Thread",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Mark Unread",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Archive Thread",
    })).toBeInTheDocument();
  });

  it("closes its context menu when another renderer menu opens", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Cross-project cleanup/ }));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.contextMenu(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("offers Local and New Worktree sub-thread launchpads for local parents", async () => {
    const onCreateSubthread = vi.fn(async () => undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        selectedItemKey="codex:thread-local"
        threads={[localThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    expect(screen.queryByRole("menuitem", { name: "Sub-thread in Same Worktree" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Sub-thread in This Directory" }));
    });

    expect(onCreateSubthread).toHaveBeenCalledWith(localThread, "local");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" }));
    });

    expect(onCreateSubthread).toHaveBeenCalledWith(localThread, "new-worktree");
  });

  it("cascades a new-workspace machine list from the second sub-thread row", async () => {
    const onCreateSubthread = vi.fn(async () => undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        selectedItemKey="codex:thread-local"
        threads={[localThread]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "unsupported", instanceId: "attic", label: "Attic Mini" },
          { availability: "offline", instanceId: "loft", label: "Loft PC" },
          { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
        ]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const openMenu = () =>
      fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    openMenu();
    const row = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
    expect(row).toHaveAttribute("aria-haspopup", "menu");
    expect(row).toHaveAttribute("aria-expanded", "false");

    // The row's own click is unchanged: a new worktree beside the parent.
    fireEvent.click(row);
    expect(onCreateSubthread).toHaveBeenLastCalledWith(localThread, "new-worktree");

    openMenu();
    const reopened = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
    reopened.focus();
    fireEvent.keyDown(reopened, { key: "ArrowRight" });
    const flyout = screen.getByRole("menu", { name: "New workspace on" });
    const machines = within(flyout).getAllByRole("menuitem");
    // The parent's machine leads, set off by a separator. Connected peers
    // follow in the order they arrive; a connected peer that cannot take the
    // child stays listed, disabled, and an offline one is left out.
    expect(machines.map((item) => item.textContent)).toEqual([
      "Harbor MacParent",
      "Attic MiniUnsupported",
      "Studio Mac / work",
    ]);
    expect(within(flyout).getAllByRole("separator")).toHaveLength(1);
    expect(machines[0]!.nextElementSibling).toHaveAttribute("role", "separator");
    expect(machines[0]).toHaveFocus();
    expect(machines[1]).toHaveAttribute("aria-disabled", "true");
    expect(machines.map((item) =>
      item.querySelector(".new-thread-menu__target-dot")?.getAttribute("data-availability")))
      .toEqual(["available", "unsupported", "available"]);

    await act(async () => {
      fireEvent.click(machines[1]!);
    });
    expect(onCreateSubthread).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(machines[2]!);
    });
    expect(onCreateSubthread).toHaveBeenLastCalledWith(
      localThread,
      "new-workspace",
      { instanceId: "studio-work" },
    );
  });

  it("cascades a new-worktree machine list that names each machine's base branch", async () => {
    const onCreateSubthread = vi.fn(async () => undefined);
    const readSubthreadWorktreeBase = vi.fn(async (instanceId: string | undefined) => {
      switch (instanceId) {
        case "studio-work":
          return { available: true as const, baseBranch: "main" };
        case "mini":
          return {
            available: false as const,
            cause: "no-worktrees" as const,
            reason: "The repository has no commits yet",
          };
        case "cart":
          return { available: false as const, cause: "no-branch" as const };
        case "rack":
          throw new Error("Rack Server did not answer");
        default:
          return undefined;
      }
    });
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        selectedItemKey="codex:thread-local"
        threads={[localThread]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "offline", instanceId: "attic", label: "Attic Mini" },
          { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
          { availability: "available", instanceId: "lab", label: "Lab Box" },
          { availability: "available", instanceId: "mini", label: "Mac Mini" },
          { availability: "available", instanceId: "cart", label: "Cart Box" },
          { availability: "available", instanceId: "rack", label: "Rack Server" },
        ]}
        readSubthreadWorktreeBase={readSubthreadWorktreeBase}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const openFlyout = () => {
      fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
      const row = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
      fireEvent.mouseEnter(row.parentElement!);
      return screen.getByRole("menu", { name: "New worktree on" });
    };
    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    // A right-click alone reads no peer's directories.
    expect(readSubthreadWorktreeBase).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    let flyout = openFlyout();
    const checking = within(flyout).getAllByRole("menuitem");
    expect(checking.map((item) => item.textContent)).toEqual([
      "Harbor Macfrom codex/thread-centric-uiParent",
      "Studio Mac / workChecking…",
      "Lab BoxChecking…",
      "Mac MiniChecking…",
      "Cart BoxChecking…",
      "Rack ServerChecking…",
    ]);
    // Disabled until the machine answers, with its reachable dot.
    expect(checking[1]).toHaveAttribute("aria-disabled", "true");
    expect(checking[1]).toHaveAttribute("title", "Looking for PwrAgent on Studio Mac / work");
    expect(checking[1]!.querySelector(".new-thread-menu__target-dot"))
      .toHaveAttribute("data-availability", "available");
    await act(async () => {});
    const machines = within(flyout).getAllByRole("menuitem");
    // The peer's checkout is not on the parent's branch, and the row says so.
    expect(machines.map((item) => item.textContent)).toEqual([
      "Harbor Macfrom codex/thread-centric-uiParent",
      "Studio Mac / workfrom main",
      "Lab BoxNo project",
      "Mac MiniNo worktrees",
      "Cart BoxNo branch",
      "Rack ServerCouldn't check",
    ]);
    expect(machines.map((item) => item.getAttribute("aria-disabled"))).toEqual([
      null, null, "true", "true", "true", "true",
    ]);
    expect(machines.map((item) => item.getAttribute("title"))).toEqual([
      "codex/thread-centric-ui",
      "main",
      "Lab Box has no project named PwrAgent",
      "The repository has no commits yet",
      "PwrAgent there is on no branch to start a worktree from",
      "Rack Server did not answer",
    ].map((title, index) => index < 2 ? `from ${title}` : title));
    expect(machines.map((item) =>
      item.querySelector(".new-thread-menu__target-dot")?.getAttribute("data-availability")))
      .toEqual(["available", "available", "no-project", "no-project", "no-project", "no-project"]);
    // Offline machines are not listed or asked; the parent's own machine
    // needs no answer.
    expect(readSubthreadWorktreeBase.mock.calls.map(([instanceId]) => instanceId).sort())
      .toEqual(["cart", "lab", "mini", "rack", "studio-work"]);
    expect(readSubthreadWorktreeBase).toHaveBeenCalledWith(
      "studio-work",
      { kind: "directory", label: "PwrAgent", path: "/Users/fixture-user/pwrdrvr/PwrAgent" },
      "codex/thread-centric-ui",
    );

    for (const machine of machines.slice(2)) {
      fireEvent.click(machine);
    }
    expect(onCreateSubthread).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(machines[1]!);
    });
    expect(onCreateSubthread).toHaveBeenLastCalledWith(
      localThread,
      "new-worktree",
      { instanceId: "studio-work", baseBranch: "main" },
    );

    flyout = openFlyout();
    await act(async () => {});
    await act(async () => {
      fireEvent.click(within(flyout).getAllByRole("menuitem")[0]!);
    });
    expect(onCreateSubthread).toHaveBeenLastCalledWith(
      localThread,
      "new-worktree",
      { baseBranch: "codex/thread-centric-ui" },
    );
  });

  it("matches this machine's differently named checkout using the peer's selected detail", async () => {
    const remoteParent: NavigationThreadSummary = {
      ...localThread,
      id: "thread-remote-parent",
      title: "Remote parent",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "mini" },
          threadId: "thread-remote-parent",
        },
        instanceLabel: "Mac Mini",
        peerStatus: "connected",
        capabilities: ["environment_actions", "launchpad_metadata", "thread_navigation", "turn_control"],
      },
    };
    const repositoryKey = "github.com/fixture/project";
    const readThreadWorktreeAvailability = vi.fn(async () => ({
      available: true,
      thread: { ...remoteParent, primaryGitRepository: repositoryKey },
    }));
    const onCreateSubthread = vi.fn(async () => undefined);
    const renamedCheckout = { kind: "directory" as const, label: "Renamed clone", path: "/src/renamed-clone", repositoryKey };
    const readSubthreadWorktreeBase = vi.fn(async (_instanceId: string | undefined, project: ProjectIdentity) =>
      findPeerCounterpartDirectory(project, [renamedCheckout]) ? { available: true as const, baseBranch: "release" } : undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={[]}
        inboxThreads={[remoteParent]}
        loading={false}
        threads={[remoteParent]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "available", instanceId: "mini", label: "Mac Mini" },
        ]}
        readThreadWorktreeAvailability={readThreadWorktreeAvailability}
        readSubthreadWorktreeBase={readSubthreadWorktreeBase}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Remote parent" }));
    fireEvent.mouseEnter((await screen.findByRole("menuitem", { name: "Sub-thread in New Worktree" })).parentElement!);
    const flyout = screen.getByRole("menu", { name: "New worktree on" });
    await act(async () => {});
    const machines = within(flyout).getAllByRole("menuitem");
    expect(machines.map((item) => item.textContent)).toEqual([
      "Mac Minifrom codex/thread-centric-uiParent",
      "Harbor Macfrom release",
    ]);
    // Undefined is this machine; the parent's peer is not asked about itself.
    expect(readSubthreadWorktreeBase.mock.calls).toEqual([[
      undefined,
      { kind: "directory", label: "PwrAgent", path: "/Users/fixture-user/pwrdrvr/PwrAgent", repositoryKey },
      "codex/thread-centric-ui",
    ]]);
    expect(readThreadWorktreeAvailability).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(machines[1]!);
    });
    expect(onCreateSubthread).toHaveBeenLastCalledWith(
      remoteParent,
      "new-worktree",
      { baseBranch: "release" },
    );
  });

  it("keeps the machine list reachable while the owner's worktree check runs", async () => {
    const onCreateSubthread = vi.fn(async () => undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        threads={[localThread]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
        ]}
        readThreadWorktreeAvailability={() => new Promise<never>(() => undefined)}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    const row = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
    expect(row).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(row);
    expect(onCreateSubthread).not.toHaveBeenCalled();

    fireEvent.mouseEnter(row.parentElement!);
    const flyout = screen.getByRole("menu", { name: "New workspace on" });
    await act(async () => {
      fireEvent.click(within(flyout).getByRole("menuitem", { name: "Studio Mac / work" }));
    });
    expect(onCreateSubthread).toHaveBeenCalledWith(
      localThread,
      "new-workspace",
      { instanceId: "studio-work" },
    );
  });

  it("reaches the machine list by keyboard while the owner's worktree check runs", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        threads={[localThread]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
        ]}
        readThreadWorktreeAvailability={() => new Promise<never>(() => undefined)}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    const row = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
    expect(row).toHaveAttribute("aria-disabled", "true");
    // Only the row's click waits on the check, so the arrows still stop on it.
    for (let step = 0; step < 20 && document.activeElement !== row; step += 1) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "ArrowDown" });
    }
    expect(row).toHaveFocus();

    fireEvent.keyDown(row, { key: "ArrowRight" });
    const flyout = screen.getByRole("menu", { name: "New workspace on" });
    expect(within(flyout).getAllByRole("menuitem")[0]).toHaveFocus();
  });

  it("asks each machine once per opening, however often the provider changes", async () => {
    const read = vi.fn(async () => ({ available: true as const, baseBranch: "main" }));
    const sidebar = (provider: typeof read) => (
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        threads={[localThread]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
        ]}
        readSubthreadWorktreeBase={provider}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );
    const { rerender } = render(sidebar(read));
    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    fireEvent.mouseEnter(
      screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" }).parentElement!,
    );
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);

    // The navigation hook hands over a new provider on every directory
    // refresh; an open flyout must not ask again or fall back to "Checking…".
    rerender(sidebar(vi.fn((...args: Parameters<typeof read>) => read(...args))));
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    const flyout = screen.getByRole("menu", { name: "New worktree on" });
    expect(within(flyout).getAllByRole("menuitem")[1]).toHaveTextContent("Studio Mac / workfrom main");
  });

  it("walks every flyout row by keyboard and keeps Home and End inside it", async () => {
    const readSubthreadWorktreeBase = vi.fn(async (instanceId: string | undefined) =>
      instanceId === "studio-work"
        ? { available: true as const, baseBranch: "main" }
        : undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        threads={[localThread]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
          { availability: "available", instanceId: "lab", label: "Lab Box" },
          { availability: "unsupported", instanceId: "attic", label: "Attic Mini" },
        ]}
        readSubthreadWorktreeBase={readSubthreadWorktreeBase}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    const row = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
    row.focus();
    fireEvent.keyDown(row, { key: "ArrowRight" });
    await act(async () => {});
    const flyout = screen.getByRole("menu", { name: "New worktree on" });
    const [harbor, studio, lab, attic] = within(flyout).getAllByRole("menuitem");
    expect(harbor).toHaveFocus();

    const press = (key: string) =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    press("ArrowDown");
    expect(studio).toHaveFocus();
    // Disabled machines are stops too, so their reason can be heard.
    press("ArrowDown");
    expect(lab).toHaveFocus();
    expect(lab).toHaveAttribute("aria-disabled", "true");
    // The outer menu counts every item in it; the flyout keeps Home and End.
    press("End");
    expect(attic).toHaveFocus();
    press("Home");
    expect(harbor).toHaveFocus();
    press("ArrowUp");
    expect(attic).toHaveFocus();

    press("ArrowLeft");
    expect(screen.queryByRole("menu", { name: "New worktree on" })).toBeNull();
    expect(row).toHaveFocus();
  });

  it.each([false, true])("waits for owner Git capability before enabling creation (%s)", async (available) => {
    let resolveAvailability!: (available: boolean) => void;
    const readThreadWorktreeAvailability = vi.fn(async (thread: NavigationThreadSummary) => ({
      thread, available: await new Promise<boolean>((resolve) => { resolveAvailability = resolve; }),
    }));
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        threads={[localThread]}
        readThreadWorktreeAvailability={readThreadWorktreeAvailability}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    expect(screen.queryByRole("menuitem", { name: /New Workspace/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" })).toBeDisabled();
    await act(async () => { resolveAvailability(available); });
    expect(screen.getByRole("menuitem", {
      name: available ? "Sub-thread in New Worktree" : "Sub-thread in New Workspace",
    })).toBeEnabled();
    expect(readThreadWorktreeAvailability).toHaveBeenCalledWith(localThread);
  });

  it("keeps Sub-thread in New Worktree label and holds worktree flyout checks while availability is pending", async () => {
    let resolveAvailability!: (availability: { available: boolean; thread: NavigationThreadSummary }) => void;
    const readThreadWorktreeAvailability = vi.fn(
      () => new Promise<{ available: boolean; thread: NavigationThreadSummary }>((resolve) => {
        resolveAvailability = resolve;
      }),
    );
    const readSubthreadWorktreeBase = vi.fn(async () => ({
      available: true as const,
      baseBranch: "main",
    }));
    const onCreateSubthread = vi.fn(async () => undefined);
    const worktreeThread: NavigationThreadSummary = {
      ...localThread,
      id: "thread-worktree-menu",
      title: "Worktree kebab label check",
      linkedDirectories: [
        {
          id: "worktree-pwragent",
          label: "PwrAgnt",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
          worktreePath: "/Users/fixture-user/.pwragent/worktrees/abc/PwrAgnt",
          kind: "worktree",
        },
      ],
    };
    const remoteWorktreeThread: NavigationThreadSummary = {
      ...worktreeThread,
      id: "thread-remote-worktree-menu",
      title: "Remote worktree kebab label check",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "studio-work" },
          threadId: "thread-remote-worktree-menu",
        },
        instanceLabel: "Studio Mac / work",
        peerStatus: "connected",
        capabilities: ["environment_actions", "launchpad_metadata", "thread_navigation", "turn_control"],
      },
    };
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[worktreeThread, remoteWorktreeThread]}
        loading={false}
        threads={[worktreeThread, remoteWorktreeThread]}
        localMachineLabel="Harbor Mac"
        newThreadFederationTargets={[
          { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
        ]}
        readThreadWorktreeAvailability={readThreadWorktreeAvailability}
        readSubthreadWorktreeBase={readSubthreadWorktreeBase}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // Local worktree parent: label stays "New Worktree", flyout defers peer checks
    // and disables the parent row until owner worktree availability resolves.
    fireEvent.contextMenu(screen.getByRole("button", { name: "Worktree kebab label check" }));
    expect(screen.getByRole("menuitem", { name: "Sub-thread in Same Worktree" })).toBeEnabled();
    expect(screen.queryByRole("menuitem", { name: /New Workspace/ })).toBeNull();
    const row = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
    expect(row).toHaveAttribute("aria-disabled", "true");

    fireEvent.mouseEnter(row.parentElement!);
    const flyout = screen.getByRole("menu", { name: "New worktree on" });
    expect(readSubthreadWorktreeBase).not.toHaveBeenCalled();
    const pendingMachines = within(flyout).getAllByRole("menuitem");
    expect(pendingMachines.map((item) => item.textContent)).toEqual([
      "Harbor MacChecking…",
      "Studio Mac / workChecking…",
    ]);
    expect(pendingMachines[0]).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(pendingMachines[0]!);
    expect(onCreateSubthread).not.toHaveBeenCalled();

    await act(async () => { resolveAvailability({ available: true, thread: worktreeThread }); });
    expect(screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" }))
      .not.toHaveAttribute("aria-disabled", "true");
    expect(readSubthreadWorktreeBase).toHaveBeenCalledTimes(1);
    const resolvedMachines = within(flyout).getAllByRole("menuitem");
    expect(resolvedMachines.map((item) => item.textContent)).toEqual([
      "Harbor Macfrom codex/thread-centric-uiParent",
      "Studio Mac / workfrom main",
    ]);
    expect(resolvedMachines[0]).not.toHaveAttribute("aria-disabled", "true");
    await act(async () => { fireEvent.click(resolvedMachines[0]!); });
    expect(onCreateSubthread).toHaveBeenLastCalledWith(
      worktreeThread,
      "new-worktree",
      { baseBranch: "codex/thread-centric-ui" },
    );

    // Remote worktree parent: parent machine row also waits on the owner check,
    // and peer lookup waits for the owner's thread detail (primaryGitRepository).
    readSubthreadWorktreeBase.mockClear();
    onCreateSubthread.mockClear();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Remote worktree kebab label check" }));
    const remoteRow = screen.getByRole("menuitem", { name: "Sub-thread in New Worktree" });
    expect(remoteRow).toHaveAttribute("aria-disabled", "true");

    fireEvent.mouseEnter(remoteRow.parentElement!);
    const remoteFlyout = screen.getByRole("menu", { name: "New worktree on" });
    expect(readSubthreadWorktreeBase).not.toHaveBeenCalled();
    const pendingRemoteMachines = within(remoteFlyout).getAllByRole("menuitem");
    expect(pendingRemoteMachines.map((item) => item.textContent)).toEqual([
      "Studio Mac / workChecking…",
      "Harbor MacChecking…",
    ]);
    expect(pendingRemoteMachines[0]).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(pendingRemoteMachines[0]!);
    expect(onCreateSubthread).not.toHaveBeenCalled();

    const repositoryKey = "github.com/fixture/project";
    await act(async () => {
      resolveAvailability({
        available: true,
        thread: { ...remoteWorktreeThread, primaryGitRepository: repositoryKey },
      });
    });
    expect(readSubthreadWorktreeBase).toHaveBeenCalledTimes(1);
    expect(readSubthreadWorktreeBase).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ repositoryKey }),
      "codex/thread-centric-ui",
    );
    const resolvedRemoteMachines = within(remoteFlyout).getAllByRole("menuitem");
    expect(resolvedRemoteMachines[0]).not.toHaveAttribute("aria-disabled", "true");
    await act(async () => { fireEvent.click(resolvedRemoteMachines[0]!); });
    expect(onCreateSubthread).toHaveBeenLastCalledWith(
      remoteWorktreeThread,
      "new-worktree",
      { instanceId: "studio-work", baseBranch: "codex/thread-centric-ui" },
    );
  });

  it.each([undefined, { currentBranch: "main", worktreeCreationAvailable: false }])(
    "offers workspace actions without worktrees when Git creation is unavailable (%j)",
    async (gitStatus) => {
      const workspaceThread = {
        ...localThread,
        gitBranch: undefined,
        projectKey: "/scratch/research",
        linkedDirectories: [{ id: "scratch", label: "Research", path: "/scratch/research", kind: "local" as const }],
      };
      const onCreateSubthread = vi.fn(async () => undefined);
      const onForkThread = vi.fn(async () => undefined);
      render(
        <Sidebar
          backends={[{ ...backends[0]!, capabilities: { ...backends[0]!.capabilities, forkThread: true } }]}
          browseMode="inbox"
          directories={[{ ...directories[0]!, kind: "workspace", path: "/scratch/research", gitStatus }]}
          inboxThreads={[workspaceThread]}
          loading={false}
          threads={[workspaceThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onCreateSubthread={onCreateSubthread}
          onForkThread={onForkThread}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );
      const openMenu = () => fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
      openMenu();
      expect(screen.queryAllByRole("menuitem", { name: /Worktree/ })).toHaveLength(0);
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Sub-thread in This Directory" }));
      });
      expect(onCreateSubthread).toHaveBeenCalledWith(workspaceThread, "local");
      openMenu();
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Sub-thread in New Workspace" }));
      });
      expect(onCreateSubthread).toHaveBeenCalledWith(workspaceThread, "new-workspace");
      openMenu();
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Fork in This Directory" }));
      });
      expect(onForkThread).toHaveBeenCalledWith(workspaceThread, "local");
      openMenu();
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Fork in New Workspace" }));
      });
      expect(onForkThread).toHaveBeenCalledWith(workspaceThread, "new-workspace");
    },
  );

  it("forks a Codex thread from the thread context menu", async () => {
    const onForkThread = vi.fn(async () => undefined);
    const forkBackends: BackendSummary[] = [
      {
        ...backends[0]!,
        capabilities: {
          ...backends[0]!.capabilities,
          forkThread: true,
        },
      },
    ];
    render(
      <Sidebar
        backends={forkBackends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onForkThread={onForkThread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Cross-project cleanup/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Fork into New Worktree" }));
    });

    expect(onForkThread).toHaveBeenCalledWith(sharedThread, "new-worktree");
  });

  it("offers Local and New Worktree forks for local parent threads", async () => {
    const onForkThread = vi.fn(async () => undefined);
    const forkBackends: BackendSummary[] = [
      {
        ...backends[0]!,
        capabilities: {
          ...backends[0]!.capabilities,
          forkThread: true,
        },
      },
    ];
    render(
      <Sidebar
        backends={forkBackends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[localThread]}
        loading={false}
        selectedItemKey="codex:thread-local"
        threads={[localThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onForkThread={onForkThread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    expect(screen.queryByRole("menuitem", { name: "Fork into Same Worktree" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Fork in This Directory" }));
    });

    expect(onForkThread).toHaveBeenCalledWith(localThread, "local");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Local checkout cleanup" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Fork into New Worktree" }));
    });

    expect(onForkThread).toHaveBeenCalledWith(localThread, "new-worktree");
  });

  it("hides fork actions when the backend does not advertise fork support", () => {
    const onForkThread = vi.fn(async () => undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onForkThread={onForkThread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Cross-project cleanup/ }));

    expect(screen.queryByRole("menuitem", { name: "Fork into Same Worktree" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Fork into New Worktree" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Fork in This Directory" })).toBeNull();
  });

  it("exposes sub-thread and fork actions on a child card", async () => {
    const onCreateSubthread = vi.fn(async () => undefined);
    const onForkThread = vi.fn(async () => undefined);
    const forkBackends: BackendSummary[] = [
      {
        ...backends[0]!,
        capabilities: { ...backends[0]!.capabilities, forkThread: true },
      },
    ];
    const childThread = {
      ...sharedThread,
      id: "thread-child",
      title: "Child cleanup",
      parentThreadId: sharedThread.id,
      updatedAt: sharedThread.updatedAt + 1,
    };
    render(
      <Sidebar
        backends={forkBackends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[childThread, sharedThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[childThread, sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateSubthread={onCreateSubthread}
        onForkThread={onForkThread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // A child card now offers the same spawn actions; the parent hook
    // re-parents the result to the group root, so the menu can stay open.
    fireEvent.contextMenu(screen.getByRole("button", { name: "Child cleanup" }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Sub-thread in Same Worktree" }),
      );
    });
    expect(onCreateSubthread).toHaveBeenCalledWith(childThread, "same-worktree");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Child cleanup" }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Fork into Same Worktree" }),
      );
    });
    expect(onForkThread).toHaveBeenCalledWith(childThread, "same-worktree");
  });

  it("refreshes profile quotas on hover and focus and updates the open tooltip", async () => {
    const onRefreshRateLimits = vi.fn();
    const onRequestAntigravityQuota = vi.fn();
    const props = {
      activeProfile: "work",
      backends,
      browseMode: "recents" as const,
      directories,
      inboxThreads: [],
      loading: false,
      threads: [],
      onBrowseModeChange: () => undefined,
      onCreateThread: async () => undefined,
      onOpenLaunchpad: async () => undefined,
      onSelectThread: () => undefined,
      onRefreshRateLimits,
      onRequestAntigravityQuota,
    };
    const { rerender } = render(<Sidebar {...props} />);
    const button = screen.getByRole("button", { name: /^Open PwrAgent profile menu: / });
    expect(button).toHaveAccessibleName(`Open PwrAgent profile menu: ${button.textContent}`);
    expect(onRequestAntigravityQuota).not.toHaveBeenCalled();
    fireEvent.mouseEnter(button);
    expect(onRefreshRateLimits).toHaveBeenCalledTimes(1);
    expect(onRequestAntigravityQuota).toHaveBeenCalledOnce();
    await screen.findByRole("tooltip");
    rerender(<Sidebar {...props} backends={[{
      ...backends[0]!,
      rateLimits: [{ name: "Weekly limit", usedPercent: 58 }],
    }]} />);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Weekly limit: 42% left");
    expect(button).toHaveAttribute("aria-describedby", screen.getByRole("tooltip").id);
    fireEvent.mouseLeave(button);
    fireEvent.focus(button);
    expect(onRefreshRateLimits).toHaveBeenCalledTimes(2);
    expect(onRequestAntigravityQuota).toHaveBeenCalledOnce();
  });

  it("shows the active PwrAgent and Codex profiles with account tooltip details", async () => {
    render(
      <Sidebar
        backends={[
          {
            ...backends[0]!,
            account: {
              type: "chatgpt",
              email: "work@example.com",
              planType: "pro",
            },
            rateLimits: [
              {
                name: "Credits",
                limitId: "credits",
                windowKey: "credits",
                hasCredits: true,
                remaining: 100,
              },
              {
                name: "5h limit",
                remaining: 85,
                limit: 100,
              },
              {
                name: "Weekly limit",
                usedPercent: 40,
              },
              {
                name: "GPT-5.3-Codex-Spark 5h limit",
                usedPercent: 2,
              },
              {
                name: "GPT-5.3-Codex-Spark Weekly limit",
                usedPercent: 3,
              },
            ],
          },
        ]}
        activeProfile="work"
        profiles={[
          {
            name: "work",
            displayName: "work",
            active: true,
            default: false,
            profileDir: "/home/example/.pwragent/profiles/work",
            showInMenu: true,
            canDelete: false,
            codexProfile: {
              name: "work3",
              displayName: "work3",
              codexHome: "/home/example/.codex/profiles/work3",
              source: "directory",
              exists: true,
              selected: true,
              hasAuthFile: true,
              hasConfigFile: true,
            },
          },
        ]}
        browseMode="recents"
        directories={directories}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const profileButton = screen.getByRole("button", {
      name: /^Open PwrAgent profile menu: /,
    });
    expect(profileButton).toHaveTextContent("profile:work, codex:work3");

    fireEvent.mouseEnter(profileButton);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("PwrAgent profile: work");
    expect(tooltip).toHaveTextContent("Codex profile: work3");
    expect(tooltip).toHaveTextContent("Codex account: work@example.com");
    expect(tooltip).toHaveTextContent("Plan: pro");
    expect(tooltip).toHaveTextContent("Credits: 100");
    expect(tooltip).toHaveTextContent("5h limit");
    expect(tooltip).toHaveTextContent("85% left");
    expect(tooltip).toHaveTextContent("Weekly limit: 60% left");
    expect(tooltip).toHaveTextContent("Spark 5h limit: 98% left");
    expect(tooltip).toHaveTextContent("Spark Weekly limit: 97% left");
  });

  it("keeps the sidebar Codex profile identity fixed after settings refresh", () => {
    const { rerender } = render(
      <Sidebar
        backends={backends}
        activeProfile="work"
        profiles={[
          {
            name: "work",
            displayName: "work",
            active: true,
            default: false,
            profileDir: "/home/example/.pwragent/profiles/work",
            showInMenu: true,
            canDelete: false,
            codexProfile: {
              name: "work3",
              displayName: "work3",
              codexHome: "/home/example/.codex/profiles/work3",
              source: "directory",
              exists: true,
              selected: true,
              hasAuthFile: true,
              hasConfigFile: true,
            },
          },
        ]}
        browseMode="recents"
        directories={directories}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    rerender(
      <Sidebar
        backends={backends}
        activeProfile="work"
        profiles={[
          {
            name: "work",
            displayName: "work",
            active: true,
            default: false,
            profileDir: "/home/example/.pwragent/profiles/work",
            showInMenu: true,
            canDelete: false,
            codexProfile: {
              name: "personal",
              displayName: "personal",
              codexHome: "/home/example/.codex/profiles/personal",
              source: "directory",
              exists: true,
              selected: true,
              hasAuthFile: true,
              hasConfigFile: true,
            },
          },
        ]}
        browseMode="recents"
        directories={directories}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(screen.getByRole("button", {
      name: /^Open PwrAgent profile menu: /,
    })).toHaveTextContent("profile:work, codex:work3");
  });

  it("keeps recents to a single worktree indicator on the directory chip", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const threadRow = threadCard(
      within(browseSection as HTMLElement).getByRole("button", {
        name: /Cross-project cleanup/i,
      }),
    );

    expect(within(threadRow).getByLabelText("Copy path for worktree PwrAgent")).toHaveTextContent(
      "PwrAgent"
    );
    expect(within(threadRow).queryByText("worktree")).not.toBeInTheDocument();
  });

  it("keeps kind chips for single-directory rows", () => {
    const localThread = {
      ...sharedThread,
      id: "thread-local",
      title: "Local cleanup",
      linkedDirectories: [
        {
          id: "dir-a",
          label: "PwrAgent",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
          kind: "local" as const,
        },
      ],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0],
          },
        ]}
        inboxThreads={[sharedThread, localThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread, localThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const directorySummary = within(browseSection as HTMLElement)
      .getAllByRole("button", { name: /PwrAgent/i })
      .find((button) => button.hasAttribute("aria-expanded"));
    expect(directorySummary).toBeDefined();
    fireEvent.click(directorySummary!);
    const worktreeThreadRow = threadCard(
      within(browseSection as HTMLElement).getByRole("button", {
        name: /Cross-project cleanup/i,
      }),
    );
    const localThreadRow = threadCard(
      within(browseSection as HTMLElement).getByRole("button", {
        name: /Local cleanup/i,
      }),
    );

    // Kind chips are icon-only since the 2026-08 density pass — the
    // worktree/local word lives in the copyable chip's aria-label, not
    // as visible chip text.
    expect(
      within(worktreeThreadRow).getByLabelText("Copy path for worktree PwrAgent"),
    ).toBeInTheDocument();
    expect(within(worktreeThreadRow).queryByText("worktree")).not.toBeInTheDocument();
    expect(within(worktreeThreadRow).queryByText("PwrAgent")).not.toBeInTheDocument();
    expect(
      within(localThreadRow).getByLabelText("Copy local path for PwrAgent"),
    ).toBeInTheDocument();
    expect(within(localThreadRow).queryByText("local")).not.toBeInTheDocument();
  });

  it("names every linked project in multi-directory rows", () => {
    const multiDirectoryThread = {
      ...sharedThread,
      id: "thread-multiple-directories",
      title: "Prepare PwrGit branding assets",
      linkedDirectories: [
        {
          id: "dir-pwrgit",
          label: "PwrGit",
          path: "/Users/fixture-user/github/PwrGit",
          worktreePath: "/Users/fixture-user/.codex/worktrees/pwrgit/PwrGit",
          kind: "worktree" as const,
        },
        {
          id: "dir-pwragnt",
          label: "PwrAgnt",
          path: "/Users/fixture-user/github/PwrAgnt",
          kind: "local" as const,
        },
        {
          id: "dir-pwrsnap",
          label: "PwrSnap",
          path: "/Users/fixture-user/github/PwrSnap",
          kind: "local" as const,
        },
      ],
    };
    const pwrGitDirectory: NavigationDirectorySummary = {
      key: "directory:/Users/fixture-user/github/PwrGit",
      kind: "directory",
      label: "PwrGit",
      path: "/Users/fixture-user/github/PwrGit",
      threadKeys: ["codex:thread-multiple-directories"],
      needsAttentionCount: 0,
      latestUpdatedAt: multiDirectoryThread.updatedAt,
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[pwrGitDirectory]}
        inboxThreads={[multiDirectoryThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[multiDirectoryThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const pwrGitDirectorySummary = within(browseSection as HTMLElement)
      .getAllByRole("button", { name: /^PwrGit(?:,|$)/ })
      .find((button) => button.hasAttribute("aria-expanded"));
    expect(pwrGitDirectorySummary).toBeDefined();
    fireEvent.click(pwrGitDirectorySummary!);
    const threadRow = threadCard(
      within(browseSection as HTMLElement).getByRole("button", {
        name: "Prepare PwrGit branding assets",
      }),
    );

    expect(
      within(threadRow).getByLabelText("Copy path for worktree PwrGit"),
    ).toHaveTextContent("PwrGit");
    expect(
      within(threadRow).getByLabelText("Copy path for PwrAgnt"),
    ).toHaveTextContent("PwrAgnt");
    expect(
      within(threadRow).getByLabelText("Copy path for PwrSnap"),
    ).toHaveTextContent("PwrSnap");
    expect(within(threadRow).queryByText("worktree")).not.toBeInTheDocument();
    expect(within(threadRow).queryByText("local")).not.toBeInTheDocument();
  });

  it("opens the directory launchpad from the plus button", async () => {
    const onOpenLaunchpad = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={onOpenLaunchpad}
        onSelectThread={() => undefined}
      />
    );

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Open new thread launchpad for PwrAgent",
        })
      );
    });

    expect(onOpenLaunchpad).toHaveBeenCalledWith(expect.objectContaining({ key: directories[0]!.key }), undefined);
  });

  it("shows mounted projects that are not configured on this instance", async () => {
    const unconfiguredDirectory: NavigationDirectorySummary = {
      key: "unconfigured-directory:grok-build",
      kind: "directory",
      label: "grok-build",
      localAvailability: "unconfigured",
      threadKeys: ["codex:thread-1"],
      needsAttentionCount: 0,
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[unconfiguredDirectory]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const summary = screen.getByRole("button", {
      name: /^grok-build, 1, not configured on this instance/,
    });
    expect(summary).toHaveClass("directory-row__summary--unconfigured");
    expect(screen.queryByRole("button", {
      name: "Open new thread launchpad for grok-build",
    })).not.toBeInTheDocument();

    fireEvent.mouseEnter(summary);
    expect(await screen.findByText(
      "This project directory isn't configured on this instance. Use Add Directory to connect it.",
    )).toBeInTheDocument();
  });

  it("does not highlight an opened-only launchpad as a pending draft", () => {
    const openedOnlyDirectories: NavigationDirectorySummary[] = [
      {
        ...directories[0]!,
        launchpad: {
          directoryKey: directories[0]!.key,
          directoryKind: "directory",
          directoryLabel: "PwrAgent",
          directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent",
          backend: "codex",
          executionMode: "default",
          prompt: "",
          workMode: "local",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    ];

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={openedOnlyDirectories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    expect(
      screen.getByRole("button", { name: "Open new thread launchpad for PwrAgent" }),
    ).not.toHaveClass("has-draft");
  });

  it("highlights launchpads with pending prompt data", () => {
    const pendingDirectories: NavigationDirectorySummary[] = [
      {
        ...directories[0]!,
        launchpad: {
          directoryKey: directories[0]!.key,
          directoryKind: "directory",
          directoryLabel: "PwrAgent",
          directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent",
          backend: "codex",
          executionMode: "default",
          prompt: "Pending work",
          workMode: "local",
          createdAt: 1,
          updatedAt: 2,
        },
      },
    ];

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={pendingDirectories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    expect(
      screen.getByRole("button", { name: "Open new thread launchpad for PwrAgent" }),
    ).toHaveClass("has-draft");
  });

  it("shows the thinking indicator instead of unread for an active initiated turn", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        thinkingThreadKeys={{ "codex:thread-1": true }}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const threadButton = within(browseSection as HTMLElement).getByRole("button", {
      name: /Cross-project cleanup/i,
    });

    const thinkingIndicator = threadCard(threadButton).querySelector('[data-thread-status="thinking"]');
    expect(thinkingIndicator).not.toBeNull();
    expect(thinkingIndicator).toHaveAttribute("aria-label", "Thinking");
    expect(thinkingIndicator).toHaveAttribute("title", "Thinking");
    expect(threadCard(threadButton).querySelector('[data-thread-status="unread"]')).toBeNull();
  });

  it("shows thinking from backend runtime status after renderer HMR", () => {
    const activeThread = {
      ...sharedThread,
      threadStatus: "active" as const,
    };
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[activeThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[activeThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const threadButton = within(browseSection as HTMLElement).getByRole("button", {
      name: /Cross-project cleanup/i,
    });

    expect(
      threadCard(threadButton).querySelector('[data-thread-status="thinking"]')
    ).not.toBeNull();
  });

  it("separates active and reviewable threads in directory counts", async () => {
    const backendActiveThread = {
      ...sharedThread,
      id: "thread-backend-active",
      title: "Backend-reported active thread",
      threadStatus: "active" as const,
    };
    const locallyThinkingThread = {
      ...sharedThread,
      id: "thread-locally-thinking",
      title: "Locally initiated active thread",
    };
    const idleThread = {
      ...sharedThread,
      id: "thread-idle",
      title: "Idle thread",
      threadStatus: "idle" as const,
      inbox: {
        inInbox: true,
        reason: "updated-since-seen" as const,
        lastSeenUpdatedAt: sharedThread.updatedAt - 1,
      },
    };
    const directory: NavigationDirectorySummary = {
      ...directories[0]!,
      // The summary's persisted Inbox aggregate includes all three threads,
      // but the renderer must not count the two active ones again as review.
      needsAttentionCount: 3,
      threadKeys: [
        "codex:thread-backend-active",
        "codex:thread-locally-thinking",
        "codex:thread-idle",
      ],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directory]}
        inboxThreads={[backendActiveThread, locallyThinkingThread, idleThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        thinkingThreadKeys={{ "codex:thread-locally-thinking": true }}
        threads={[backendActiveThread, locallyThinkingThread, idleThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The activity signal lives on the Attention tab now, not on Directories.
    expect(screen.getByRole("tab", { name: "Directories" })).toBeInTheDocument();
    expect(
      screen.getByRole("tab", {
        name: "Attention, 2 active threads, 1 thread to review",
      }),
    ).toBeInTheDocument();

    const summary = screen
      .getAllByRole("button", { name: /PwrAgent/i })
      .find((button) => button.hasAttribute("aria-expanded"));
    expect(summary).toBeDefined();
    // Indicator + bare count only: the words live in the hover tooltip, and
    // the button's aria-label still spells both out for assistive tech.
    const activeCount = summary!.querySelector("[data-active-thread-count]");
    expect(activeCount).toHaveAttribute("data-active-thread-count", "2");
    expect(activeCount).toHaveTextContent(/^2$/);
    const reviewCount = summary!.querySelector("[data-review-thread-count]");
    expect(reviewCount).toHaveAttribute("data-review-thread-count", "1");
    expect(reviewCount).toHaveTextContent(/^1$/);
    // The Attention tab's shape, not a second one: `.signal-count` with the
    // mark BEFORE the digits. These counts read count-then-mark until the
    // rail and the tab above it were three different renderings of one idea
    // — see `SignalCount.tsx`.
    for (const count of [activeCount!, reviewCount!]) {
      expect(count).toHaveClass("signal-count");
      expect(count.lastElementChild).toHaveClass("signal-count__value");
      expect(count.firstElementChild).not.toHaveClass("signal-count__value");
    }
    expect(activeCount).toHaveClass("signal-count--active");
    expect(reviewCount).toHaveClass("signal-count--idle");

    fireEvent.mouseEnter(activeCount!);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "2 active threads",
    );
    fireEvent.mouseLeave(activeCount!);

    fireEvent.mouseEnter(reviewCount!);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "1 thread to review",
    );
  });

  // WCAG 2.5.3 (Label in Name), checked as axe's `label-content-name-mismatch`
  // checks it: the header's text nodes joined with nothing between them, split
  // into words, must appear in its name in order (punctuation is not a word).
  // The header once read "PwrAgentPaused211" to axe against the name
  // "PwrAgent, forge activity paused, 2 active threads on this machine, ...".
  it.each([
    { paused: false, busy: false },
    { paused: true, busy: false },
    { paused: false, busy: true },
    { paused: true, busy: true },
  ])("names a directory header with its visible text first (%o)", ({ paused, busy }) => {
    const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter(Boolean);
    const thread = (id: string, extra: Partial<NavigationThreadSummary>): NavigationThreadSummary => ({
      ...sharedThread, id, title: id, inbox: { inInbox: false }, threadStatus: "idle", ...extra,
    });
    const threads = busy
      ? [
        thread("local-a", { threadStatus: "active" }),
        thread("local-b", { threadStatus: "active" }),
        thread("peer", { threadStatus: "active", federation: { instanceLabel: "Studio", ref: {
          backend: "codex", threadId: "peer", target: { scope: "remote", instanceId: "peer-1" },
        } } }),
        thread("unread", { inbox: { inInbox: true, reason: "updated-since-seen", lastSeenUpdatedAt: sharedThread.updatedAt - 1 } }),
      ]
      : [thread("quiet", {})];
    const directory: NavigationDirectorySummary = {
      ...directories[0]!,
      threadKeys: threads.map(threadSummaryIdentityKey),
      ...(paused ? { forgeAutomation: { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 1_000 } } : {}),
    };
    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directory]}
        inboxThreads={threads}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );
    const header = document.querySelector<HTMLElement>(".directory-row__summary")!;
    // The cases draw what they claim to, or the oracle checks nothing.
    expect(header.querySelector(".directory-row__paused") !== null).toBe(paused);
    expect(header.querySelectorAll(".signal-count")).toHaveLength(busy ? 3 : 0);

    const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
    let shown = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) shown += node.nodeValue ?? "";
    const label = header.getAttribute("aria-label") ?? "";
    expect(words(label).slice(0, words(shown).length), label).toEqual(words(shown));
    // A count-free project keeps its bare name, which specs anchor on.
    if (!paused && !busy) expect(label).toBe(directories[0]!.label);
  });

  it.each([false, true])("matches directory local/remote scanners to Attention (local activity: %s)", async (localActive) => {
    const remote: NavigationThreadSummary = { ...sharedThread, id: "remote", title: "Remote work", threadStatus: "active",
      inbox: { inInbox: false }, federation: { instanceLabel: "Studio", ref: {
        backend: "codex", threadId: "remote", target: { scope: "remote", instanceId: "peer-1" },
      } } };
    const local: NavigationThreadSummary = { ...sharedThread, id: "local", title: "Local work", inbox: { inInbox: false },
      threadStatus: localActive ? "active" : "idle" };
    const props = (remoteThread: NavigationThreadSummary) => ({
      backends, browseMode: "directories" as const,
      directories: [{ ...directories[0]!, threadKeys: [threadSummaryIdentityKey(local), threadSummaryIdentityKey(remoteThread)] }],
      inboxThreads: [], threads: [local, remoteThread], loading: false, creatingThread: undefined, selectedItemKey: undefined,
      onBrowseModeChange: () => undefined, onCreateThread: async () => undefined,
      onOpenLaunchpad: async () => undefined, onSelectThread: () => undefined,
    });
    const view = render(<Sidebar {...props(remote)} />);
    const directoryHeader = () => screen.getAllByRole("button", { name: /PwrAgent/i })
      .find((button) => button.hasAttribute("aria-expanded"))!;
    const header = directoryHeader();
    const remoteCount = header.querySelector("[data-remote-active-thread-count]");
    expect(remoteCount).toHaveAttribute("data-remote-active-thread-count", "1");
    expect(remoteCount).toHaveClass("signal-count--remote-active");
    expect(header).toHaveAttribute("aria-label", expect.stringContaining("1 active thread on other instances"));
    const localCount = header.querySelector(".signal-count--active");
    if (localActive) {
      expect(localCount).toHaveAttribute("data-active-thread-count", "1");
      expect(header).toHaveAttribute("aria-label", expect.stringContaining("1 active thread on this machine"));
    } else {
      expect(localCount).toBeNull();
    }
    const tab = screen.getByRole("tab", { name: /^Attention,/ });
    expect(tab.querySelector("[data-attention-active-count]"))
      .toHaveAttribute("data-attention-active-count", localActive ? "1" : "0");
    expect(tab.querySelector("[data-attention-remote-active-count]"))
      .toHaveAttribute("data-attention-remote-active-count", "1");
    fireEvent.mouseEnter(remoteCount!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("1 active thread on other instances");
    fireEvent.mouseLeave(remoteCount!);

    view.rerender(<Sidebar {...props({ ...remote, threadStatus: "idle" })} />);
    expect(directoryHeader().querySelector("[data-remote-active-thread-count]")).toBeNull();
    expect(screen.getByRole("tab", { name: /^Attention,/ }).querySelector("[data-attention-remote-active-count]"))
      .toHaveAttribute("data-attention-remote-active-count", "0");
  });

  it("shows an approval chip for threads waiting on an approval request", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        approvalRequestThreadKeys={{ "codex:thread-1": true }}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const threadRow = threadCard(
      within(browseSection as HTMLElement).getByRole("button", {
        name: /Cross-project cleanup/i,
      }),
    );

    const approvalChip = within(threadRow).getByLabelText("Waiting for approval");
    expect(approvalChip).toHaveTextContent("Waiting for approval");
    expect(approvalChip).not.toHaveTextContent("!");
    // The label says it all; a native title only repeated it over the card.
    expect(approvalChip).not.toHaveAttribute("title");
  });

  it("shows an input-needed chip for threads waiting on user input", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        inputRequestThreadKeys={{ "codex:thread-1": true }}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const threadRow = threadCard(
      within(browseSection as HTMLElement).getByRole("button", {
        name: /Cross-project cleanup/i,
      }),
    );

    const inputChip = within(threadRow).getByLabelText("Input needed");
    expect(inputChip).toHaveTextContent("Input needed");
    expect(inputChip).not.toHaveTextContent("Approve");
    // The label says it all; a native title only repeated it over the card.
    expect(inputChip).not.toHaveAttribute("title");
  });

  describe.each(["local", "remote"] as const)("%s new-thread unread counts", (owner) => {
    it.each(["directories", "attention", "inbox", "recents"] as const)(
      "marks counted new threads in %s and clears the cookie when seen",
      (browseMode) => {
        const thread: NavigationThreadSummary = {
          ...sharedThread,
          ...(owner === "remote" ? {
            federation: {
              instanceLabel: "studio",
              ref: {
                backend: "codex",
                target: { scope: "remote", instanceId: "peer-1" },
                threadId: sharedThread.id,
              },
            },
          } : {}),
        };
        const props = {
          backends,
          browseMode,
          directories,
          inboxThreads: [thread],
          loading: false,
          creatingThread: undefined,
          selectedItemKey: undefined,
          threads: [thread],
          onBrowseModeChange: () => undefined,
          onCreateThread: async () => undefined,
          onOpenLaunchpad: async () => undefined,
          onSelectThread: () => undefined,
        };
        const view = render(<Sidebar {...props} />);
        expect(screen.getByRole("tab", {
          name: "Attention, 0 active threads, 1 thread to review",
        })).toBeInTheDocument();
        if (browseMode === "directories") {
          fireEvent.click(screen.getByRole("button", {
            name: "PwrAgent, 1, 1 thread to review",
          }));
        }
        const row = threadCard(screen.getByRole("button", { name: thread.title }));
        expect(row.querySelector('[data-thread-status="unread"]')).not.toBeNull();
        expect(row.querySelector('[data-thread-status="thinking"]')).toBeNull();

        const seen = { ...thread, inbox: { inInbox: false } };
        view.rerender(<Sidebar {...props} threads={[seen]} inboxThreads={[]} />);
        expect(screen.getByRole("tab", {
          name: "Attention, 0 active threads, 0 threads to review",
        })).toBeInTheDocument();
        expect(view.container.querySelector('[data-thread-status="unread"]')).toBeNull();
      },
    );
  });

  it("shows an unread marker in recents for threads updated since they were seen", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[updatedSinceSeenThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[updatedSinceSeenThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const threadButton = within(browseSection as HTMLElement).getByRole("button", {
      name: /Updated thread/i,
    });

    expect(threadCard(threadButton).querySelector('[data-thread-status="thinking"]')).toBeNull();
    const unreadIndicator = threadCard(threadButton).querySelector('[data-thread-status="unread"]');
    expect(unreadIndicator).not.toBeNull();
    expect(unreadIndicator).toHaveAttribute("aria-label", "Unread update");
    expect(unreadIndicator).toHaveAttribute("title", "Unread update");
    expect(
      threadCard(threadButton).querySelector('[data-thread-status="unread"] .thread-row__status-cookie')
    ).not.toBeNull();
    expect(unreadIndicator).not.toHaveTextContent("!");
  });

  describe("Attention lens", () => {
    const activeThread = {
      ...sharedThread,
      id: "thread-active",
      title: "Active thread",
      threadStatus: "active" as const,
      inbox: { inInbox: false },
    };
    const unreadThread = {
      ...updatedSinceSeenThread,
      id: "thread-unread",
      title: "Unread thread",
    };
    const idleThread = {
      ...sharedThread,
      id: "thread-idle",
      title: "Idle thread",
      inbox: { inInbox: false },
    };
    const allThreads = [activeThread, unreadThread, idleThread];

    const renderAttention = (
      browseMode: "attention" | "inbox" = "attention",
      onBrowseModeChange = vi.fn(),
    ) =>
      render(
        <Sidebar
          backends={backends}
          browseMode={browseMode}
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={onBrowseModeChange}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

    const renderAttentionPickable = () =>
      render(
        <Sidebar
          backends={backends}
          browseMode="inbox"
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={() => undefined}
          onAttentionScopeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

    it("lists only threads in progress or waiting to be reviewed", () => {
      renderAttention();

      const browseSection = screen.getByRole("region", {
        name: "Thread browser",
      });
      const rows = within(browseSection as HTMLElement).getAllByRole("button", {
        name: /Active thread|Unread thread|Idle thread/i,
      });
      expect(rows.map((row) => threadCard(row).textContent)).toEqual([
        expect.stringContaining("Active thread"),
        expect.stringContaining("Unread thread"),
      ]);
    });

    it("shows active and unread children even when their selected parent is outside Attention", () => {
      const parent = { ...idleThread, subthreadsCollapsed: true };
      const children = [activeThread, unreadThread].map((thread) => ({ ...thread,
        parentThreadId: parent.id, parentThreadBackend: parent.source,
      }));
      render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          directories={directories}
          loading={false}
          selectedItemKey={`codex:${parent.id}`}
          threads={[parent, ...children]}
          onBrowseModeChange={vi.fn()}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={vi.fn()}
        />,
      );
      expect(screen.getByRole("tab", { name: "Attention, 1 active thread, 1 thread to review" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Active thread" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Unread thread" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Idle thread" })).not.toBeInTheDocument();
    });

    it("holds row order while live turns keep re-sorting the snapshot", () => {
      // The snapshot arrives in most-recently-updated order, and a running
      // turn rewrites `updatedAt` on every streamed item, so the incoming
      // order flips constantly while two turns are live. The lens ranks by
      // turn instead — see attention-order.ts — so the rows must not move.
      const secondActiveThread = {
        ...activeThread,
        id: "thread-active-2",
        title: "Second active thread",
      };
      const props = {
        backends,
        browseMode: "attention" as const,
        directories,
        loading: false,
        creatingThread: undefined,
        selectedItemKey: undefined,
        onBrowseModeChange: () => undefined,
        onCreateThread: async () => undefined,
        onOpenLaunchpad: async () => undefined,
        onSelectThread: () => undefined,
      };
      const attentionRowTitles = () => {
        const browseSection = screen.getByRole("region", {
          name: "Thread browser",
        });
        return within(browseSection as HTMLElement)
          .getAllByRole("button", {
            name: /Active thread|Second active thread/i,
          })
          .map((row) => (threadCard(row).textContent?.includes("Second") ? "second" : "first"));
      };

      const ordered = [activeThread, secondActiveThread];
      const { rerender } = render(
        <Sidebar {...props} inboxThreads={ordered} threads={ordered} />,
      );
      expect(attentionRowTitles()).toEqual(["first", "second"]);

      const reordered = [secondActiveThread, activeThread];
      rerender(<Sidebar {...props} inboxThreads={reordered} threads={reordered} />);
      expect(attentionRowTitles()).toEqual(["first", "second"]);
    });

    it("reports both counts on the tab and switches to the lens", () => {
      const onBrowseModeChange = vi.fn();
      renderAttention("inbox", onBrowseModeChange);

      const tab = screen.getByRole("tab", {
        name: "Attention, 1 active thread, 1 thread to review",
      });
      expect(tab).toHaveAttribute("aria-selected", "false");
      expect(
        tab.querySelector("[data-attention-active-count]"),
      ).toHaveAttribute("data-attention-active-count", "1");
      expect(
        tab.querySelector("[data-attention-review-count]"),
      ).toHaveAttribute("data-attention-review-count", "1");

      fireEvent.click(tab);
      expect(onBrowseModeChange).toHaveBeenCalledWith("attention");
    });

    it("greys both signals — and keeps their zeros — when nothing needs attention", () => {
      render(
        <Sidebar
          backends={backends}
          browseMode="inbox"
          directories={directories}
          inboxThreads={[idleThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={[idleThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      const tab = screen.getByRole("tab", {
        name: "Attention, 0 active threads, 0 threads to review",
      });
      // The zeros stay on the tab: an idle lens has to be distinguishable
      // from a lens that lost its counts without being opened.
      const active = tab.querySelector("[data-attention-active-count]");
      const review = tab.querySelector("[data-attention-review-count]");
      expect(active).toHaveTextContent(/^0$/);
      expect(review).toHaveTextContent(/^0$/);
      expect(active).toHaveAttribute("data-zero", "true");
      expect(review).toHaveAttribute("data-zero", "true");
    });

    it("re-pins the scanner to the shared animation epoch when the count leaves zero", async () => {
      // Every thinking scanner in the app is pinned to one document-timeline
      // origin on mount (ThinkingScanner.tsx, PR #1187) so no two sweeping
      // bars are ever visibly out of phase. The zero state must therefore be
      // a DIFFERENT element, not a `ThinkingScanner` with its animation
      // switched off in CSS: `data-zero` sits on the parent span, so React
      // would keep the same scanner across the flip, its ref would never
      // re-run, and the animation CSS restarts would run unpinned forever.
      const animations = [{ startTime: 4242 }];
      let animationIndex = 0;
      const getAnimations = vi.fn(() => {
        const animation = animations[animationIndex++];
        return animation ? [animation] : [];
      });
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        "getAnimations",
      );
      Object.defineProperty(HTMLElement.prototype, "getAnimations", {
        configurable: true,
        value: getAnimations,
      });

      try {
        const idle = { ...idleThread };
        const busy = { ...idleThread, threadStatus: "active" as const };
        const sidebarProps = (threads: typeof allThreads) => ({
          backends,
          browseMode: "inbox" as const,
          directories,
          inboxThreads: threads,
          loading: false,
          creatingThread: undefined,
          selectedItemKey: undefined,
          threads,
          onBrowseModeChange: () => undefined,
          onCreateThread: async () => undefined,
          onOpenLaunchpad: async () => undefined,
          onSelectThread: () => undefined,
        });

        const view = render(<Sidebar {...sidebarProps([idle])} />);
        await Promise.resolve();

        const zeroTab = screen.getByRole("tab", { name: /^Attention,/ });
        expect(
          zeroTab.querySelector(".signal-count__dormant-scanner"),
        ).not.toBeNull();
        expect(zeroTab.querySelector(".thinking-scanner")).toBeNull();
        expect(getAnimations).not.toHaveBeenCalled();

        // 0 -> 1: the scanner must MOUNT here, which is what runs the sync ref.
        view.rerender(<Sidebar {...sidebarProps([busy])} />);
        await Promise.resolve();

        const liveTab = screen.getByRole("tab", { name: /^Attention,/ });
        expect(liveTab.querySelector(".thinking-scanner")).not.toBeNull();
        expect(
          liveTab.querySelector(".signal-count__dormant-scanner"),
        ).toBeNull();
        expect(getAnimations).toHaveBeenCalled();
        expect(animations[0]!.startTime).toBe(0);
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(
            HTMLElement.prototype,
            "getAnimations",
            originalDescriptor,
          );
        } else {
          Reflect.deleteProperty(HTMLElement.prototype, "getAnimations");
        }
      }
    });

    describe("remote turn readout", () => {
      const remoteActiveThread = {
        ...activeThread,
        id: "thread-remote-active",
        title: "Remote active thread",
        federation: {
          instanceLabel: "studio",
          ref: {
            backend: "codex" as const,
            target: { scope: "remote" as const, instanceId: "peer-1" },
            threadId: "thread-remote-active",
          },
        },
      };
      const remoteSidebarProps = (threads: typeof allThreads) => ({
        backends,
        browseMode: "inbox" as const,
        directories,
        inboxThreads: threads,
        loading: false,
        creatingThread: undefined,
        selectedItemKey: undefined,
        threads,
        onBrowseModeChange: () => undefined,
        onCreateThread: async () => undefined,
        onOpenLaunchpad: async () => undefined,
        onSelectThread: () => undefined,
      });

      it("stays off the tab entirely when no peer work has run", () => {
        // The whole point of the second readout is that an operator who never
        // federates sees the tab they always had. A permanent "0" would put a
        // federation concept on every instance's sidebar.
        render(<Sidebar {...remoteSidebarProps([activeThread, unreadThread])} />);

        const tab = screen.getByRole("tab", {
          name: "Attention, 1 active thread, 1 thread to review",
        });
        expect(
          tab.querySelector("[data-attention-remote-active-count]"),
        ).toBeNull();
      });

      it("does not split in a window fronting a peer, where nothing is ours to interrupt", async () => {
        // Every row in a viewer is that peer's work, so a "here" count would
        // sit at zero forever and "Quitting interrupts these" would describe
        // work this window cannot interrupt at all — closing it stops nothing.
        // The viewer counts the peer's turns the way an unfederated instance
        // counts its own.
        const windowWithTarget = window as typeof window & {
          __pwragentFederationTarget?: unknown;
        };
        windowWithTarget.__pwragentFederationTarget = {
          instanceId: "peer-1",
          scope: "remote",
        };
        try {
          render(
            <Sidebar {...remoteSidebarProps([remoteActiveThread, unreadThread])} />,
          );

          // The peer's live turn lands in the ordinary readout, not a
          // permanently-zero "here" plus a grey "elsewhere".
          const tab = screen.getByRole("tab", {
            name: "Attention, 1 active thread, 1 thread to review",
          });
          expect(
            tab.querySelector("[data-attention-active-count]"),
          ).toHaveAttribute("data-attention-active-count", "1");
          expect(
            tab.querySelector("[data-attention-remote-active-count]"),
          ).toBeNull();

          fireEvent.mouseEnter(tab);
          const card = await screen.findByRole("tooltip");
          expect(card).toHaveTextContent(/In progress1/);
          expect(card.textContent).not.toContain("Quitting");
          expect(card.textContent).not.toContain("elsewhere");
        } finally {
          delete windowWithTarget.__pwragentFederationTarget;
        }
      });

      it("splits local from peer turns, and says which blocks quitting", () => {
        render(
          <Sidebar
            {...remoteSidebarProps([activeThread, remoteActiveThread, unreadThread])}
          />,
        );

        const tab = screen.getByRole("tab", {
          name:
            "Attention, 1 active thread on this machine, "
            + "1 active thread on other instances, 1 thread to review",
        });
        expect(
          tab.querySelector("[data-attention-active-count]"),
        ).toHaveAttribute("data-attention-active-count", "1");
        expect(
          tab.querySelector("[data-attention-remote-active-count]"),
        ).toHaveAttribute("data-attention-remote-active-count", "1");
        // Live work, so it sweeps — both readouts mount a real scanner. The
        // remote one is neutral by token, not by being switched off.
        expect(tab.querySelectorAll(".thinking-scanner")).toHaveLength(2);
      });

      it("sweeps a peer's row in neutral, and says so, where the tab splits", () => {
        // The row's mark is the tab's "elsewhere" readout, one thread at a
        // time: same live sweep, neutral by token, so the list answers
        // "which of these does quitting interrupt?" without the tab.
        render(
          <Sidebar {...remoteSidebarProps([activeThread, remoteActiveThread])} />,
        );
        const browseSection = screen.getByRole("region", { name: "Thread browser" });
        const remoteButton = within(browseSection as HTMLElement).getByRole(
          "button",
          { name: "Remote active thread" },
        );
        const remoteMark = threadCard(remoteButton).querySelector(
          '[data-thread-status="thinking"]',
        );
        expect(remoteMark).toHaveAttribute("data-remote-work", "true");
        expect(remoteMark).toHaveClass("thread-row__status-indicator--remote");
        expect(remoteMark).toHaveAttribute("title", "Thinking on another instance");
        expect(remoteMark).toHaveAttribute(
          "aria-label",
          "Thinking on another instance",
        );
        // Not switched off: a peer's turn is running for real.
        expect(remoteMark?.querySelector(".thinking-scanner")).not.toBeNull();

        const localButton = within(browseSection as HTMLElement).getByRole(
          "button",
          { name: "Active thread" },
        );
        const localMark = threadCard(localButton).querySelector(
          '[data-thread-status="thinking"]',
        );
        expect(localMark).not.toHaveAttribute("data-remote-work");
        expect(localMark).toHaveAttribute("title", "Thinking");
      });

      it("keeps a peer's rows in accent in a window fronting that peer", () => {
        // Same gate as the tab: a viewer has no stake in any of it, so its
        // rows do not claim a distinction its tab does not make.
        const windowWithTarget = window as typeof window & {
          __pwragentFederationTarget?: unknown;
        };
        windowWithTarget.__pwragentFederationTarget = {
          instanceId: "peer-1",
          scope: "remote",
        };
        try {
          render(<Sidebar {...remoteSidebarProps([remoteActiveThread])} />);
          const browseSection = screen.getByRole("region", {
            name: "Thread browser",
          });
          const remoteButton = within(browseSection as HTMLElement).getByRole(
            "button",
            { name: /Remote active thread/i },
          );
          const mark = threadCard(remoteButton).querySelector(
            '[data-thread-status="thinking"]',
          );
          expect(mark).not.toBeNull();
          expect(mark).not.toHaveAttribute("data-remote-work");
          expect(mark).toHaveAttribute("title", "Thinking");
        } finally {
          delete windowWithTarget.__pwragentFederationTarget;
        }
      });

      it("holds a zeroed peer readout for the linger window, then drops it", () => {
        vi.useFakeTimers();
        try {
          const view = render(
            <Sidebar {...remoteSidebarProps([activeThread, remoteActiveThread])} />,
          );

          const settled = [
            activeThread,
            { ...remoteActiveThread, threadStatus: "idle" as const },
          ];
          view.rerender(<Sidebar {...remoteSidebarProps(settled)} />);

          // A row that vanishes the instant the peer finishes takes the answer
          // away exactly when it becomes interesting.
          const lingering = screen.getByRole("tab", { name: /^Attention,/ });
          const remote = lingering.querySelector(
            "[data-attention-remote-active-count]",
          );
          expect(remote).toHaveAttribute(
            "data-attention-remote-active-count",
            "0",
          );
          expect(remote).toHaveAttribute("data-zero", "true");

          act(() => {
            vi.advanceTimersByTime(30_000);
          });

          expect(
            screen
              .getByRole("tab", { name: /^Attention,/ })
              .querySelector("[data-attention-remote-active-count]"),
          ).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps the readout up when a peer starts again mid-linger", () => {
        vi.useFakeTimers();
        try {
          const idleRemote = {
            ...remoteActiveThread,
            threadStatus: "idle" as const,
          };
          const view = render(
            <Sidebar {...remoteSidebarProps([activeThread, remoteActiveThread])} />,
          );
          view.rerender(
            <Sidebar {...remoteSidebarProps([activeThread, idleRemote])} />,
          );
          act(() => {
            vi.advanceTimersByTime(20_000);
          });
          view.rerender(
            <Sidebar {...remoteSidebarProps([activeThread, remoteActiveThread])} />,
          );

          // The linger timer has to be cancelled, not merely outrun: firing it
          // would blank a readout showing live peer work.
          act(() => {
            vi.advanceTimersByTime(30_000);
          });

          expect(
            screen
              .getByRole("tab", { name: /^Attention,/ })
              .querySelector("[data-attention-remote-active-count]"),
          ).toHaveAttribute("data-attention-remote-active-count", "1");
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("counts a live turn once, as active rather than to-review", () => {
      // A thread can be both running and unread. The tab must not report it
      // twice — same split the directory headers use.
      const activeAndUnread = {
        ...unreadThread,
        id: "thread-active-unread",
        threadStatus: "active" as const,
      };

      render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          directories={directories}
          inboxThreads={[activeAndUnread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={[activeAndUnread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      expect(
        screen.getByRole("tab", {
          name: "Attention, 1 active thread, 0 threads to review",
        }),
      ).toBeInTheDocument();
    });

    it("shows a settled empty state when the queue is clear", () => {
      render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          directories={directories}
          inboxThreads={[idleThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={[idleThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      expect(
        screen.getByText("Nothing running, nothing to review."),
      ).toBeInTheDocument();
    });

    it("explains the lens in a hover card, including the live counts", async () => {
      renderAttention();

      const tab = screen.getByRole("tab", { name: /^Attention,/ });
      fireEvent.mouseEnter(tab);
      const card = await screen.findByRole("tooltip");
      // A card rather than `.viewport-tooltip`: this tab reports counts, and
      // running text made the reader parse em-dashes to find them.
      expect(card).toHaveClass("attention-card");
      expect(card).toHaveTextContent(
        /AttentionThreads in progress or waiting to be reviewedIn progress1To review1/,
      );
      expect(card).toHaveTextContent("Show Attention (Ctrl+Alt+1)");
      expect(tab).toHaveAttribute("aria-keyshortcuts", "Control+Alt+1");
      // Unfederated: no machine named, because there is nothing to tell apart.
      expect(card.textContent).not.toContain("Quitting");
      // The consequence lines exist nowhere else, so the card has to be
      // reachable to a screen reader rather than sighted-only.
      expect(tab).toHaveAttribute("aria-describedby", card.id);
      // Without a way to narrow the lens, the card stays a readout.
      expect(within(card).queryByRole("button")).toBeNull();
    });

    it("narrows the lens from a card the pointer can cross into", () => {
      vi.useFakeTimers();
      try {
        const onAttentionScopeChange = vi.fn();
        render(
          <Sidebar
            backends={backends}
            browseMode="inbox"
            directories={directories}
            inboxThreads={allThreads}
            loading={false}
            creatingThread={undefined}
            selectedItemKey={undefined}
            threads={allThreads}
            onBrowseModeChange={() => undefined}
            onAttentionScopeChange={onAttentionScopeChange}
            onCreateThread={async () => undefined}
            onOpenLaunchpad={async () => undefined}
            onSelectThread={() => undefined}
          />,
        );
        const tab = screen.getByRole("tab", { name: /^Attention,/ });
        fireEvent.mouseEnter(tab);
        // The first card waits out the lens cards' open delay.
        expect(screen.queryByRole("tooltip")).toBeNull();
        act(() => vi.advanceTimersByTime(LENS_CARD_HOVER_DELAY_MS));
        const card = screen.getByRole("tooltip");
        // The gap under the tab is part of the card, so the pointer never
        // crosses the project index or thread rows (both card triggers) on
        // the way. Its geometry is `tooltip-bridge.property.test.ts`'s.
        expect(card.querySelector(".tooltip-hover-bridge")).not.toBeNull();
        // Leaving the tab keeps the card across the bridge; reaching it
        // holds it there for as long as the pointer stays.
        fireEvent.mouseLeave(tab);
        act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS - 1));
        fireEvent.mouseEnter(card);
        act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
        expect(screen.getByRole("tooltip")).toBe(card);

        fireEvent.click(within(card).getByRole("button", { name: /To review/ }));
        expect(onAttentionScopeChange).toHaveBeenLastCalledWith("review");
        expect(screen.queryByRole("tooltip")).toBeNull();

        // A card left for good closes once the bridge runs out.
        fireEvent.mouseEnter(tab);
        fireEvent.mouseLeave(tab);
        act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
        expect(screen.queryByRole("tooltip")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("names a narrowed lens on the tab, over the list and in the card", () => {
      const onAttentionScopeChange = vi.fn();
      render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          attentionScope="review"
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={() => undefined}
          onAttentionScopeChange={onAttentionScopeChange}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );
      const tab = screen.getByRole("tab", {
        name: "Attention, 1 active thread, 1 thread to review, showing to review only",
      });
      expect(tab).toHaveAttribute("data-attention-scope", "review");
      const browseSection = screen.getByRole("region", { name: "Thread browser" });
      expect(within(browseSection).getByText(unreadThread.title)).toBeInTheDocument();
      expect(within(browseSection).queryByText(activeThread.title)).toBeNull();

      fireEvent.focus(tab);
      const card = screen.getByRole("tooltip");
      expect(within(card).getByRole("button", { name: /To review/ })).toHaveAttribute("aria-current", "true");
      expect(within(card).getByRole("button", { name: /In progress/ })).not.toHaveAttribute("aria-current");
      fireEvent.click(within(card).getByRole("button", { name: /Show All Attention/ }));
      expect(onAttentionScopeChange).toHaveBeenLastCalledWith(undefined);

      // The strip's Show All is the keyboard's way back: the card's rows
      // stay out of the Tab order.
      const showAll = screen.getByRole("button", { name: "Show All" });
      expect(showAll).not.toHaveAttribute("tabindex", "-1");
      onAttentionScopeChange.mockClear();
      fireEvent.click(showAll);
      expect(onAttentionScopeChange).toHaveBeenCalledWith(undefined);
    });

    it("shows approval, input, question, and failed filters only in the menu when non-zero", () => {
      const onAttentionScopeChange = vi.fn();
      const indexRequest: NavigationQueryRequest = {
        protocol: 2,
        consumer: "main-sidebar",
        query: { kind: "directory-index" },
      };
      const baseIndexPage = navigationQueryFixture(indexRequest, { directories, threads: allThreads });
      const withConditionalCounts = {
        ...baseIndexPage,
        counts: { ...baseIndexPage.counts, approval: 2, question: 1, failed: 3 },
      };
      const lensRequest: NavigationQueryRequest = {
        protocol: 2,
        consumer: "main-sidebar",
        query: { kind: "lens", lens: "attention" },
      };
      const lensPage = navigationQueryFixture(lensRequest, { directories, threads: allThreads });
      const pagedNav = (indexPage: typeof baseIndexPage) => ({
        presentationReady: true,
        resources: new Map([
          ["directory-index", { id: "directory-index", loading: false, state: { ...createNavigationPageState(indexRequest), page: indexPage, stale: false } }],
          ["lens", { id: "lens", loading: false, state: { ...createNavigationPageState(lensRequest), page: lensPage, stale: false } }],
        ]),
        directories: [],
        selectedDirectoryKeys: undefined,
        connected: true,
        invalidate: () => undefined,
        refresh: async () => undefined,
        loadMore: async () => undefined,
        rebaseline: async () => undefined,
        restart: async () => undefined,
        setVisibleAnchor: () => undefined,
      });
      const { rerender } = render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={() => undefined}
          onAttentionScopeChange={onAttentionScopeChange}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          pagedNavigation={pagedNav(baseIndexPage)}
        />,
      );

      const tab = screen.getByRole("tab", {
        name: "Attention, 1 active thread, 1 thread to review",
      });
      fireEvent.focus(tab);
      const emptyCard = screen.getByRole("tooltip");
      expect(within(emptyCard).queryByText("Approval needed")).toBeNull();
      expect(within(emptyCard).queryByText("Input needed")).toBeNull();
      expect(within(emptyCard).queryByText("Question")).toBeNull();
      expect(within(emptyCard).queryByText("Failed")).toBeNull();

      rerender(
        <Sidebar
          backends={backends}
          browseMode="attention"
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={() => undefined}
          onAttentionScopeChange={onAttentionScopeChange}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          pagedNavigation={pagedNav(withConditionalCounts)}
        />,
      );

      // The tab itself keeps only its in-progress + to-review indicators.
      expect(tab.textContent).toBe("11");
      const card = screen.getByRole("tooltip");
      expect(within(card).getByRole("button", { name: /Approval needed\s*2/ })).toBeInTheDocument();
      expect(within(card).queryByText("Input needed")).toBeNull();
      expect(within(card).getByRole("button", { name: /Question\s*1/ })).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: /Failed\s*3/ })).toBeInTheDocument();

      fireEvent.click(within(card).getByRole("button", { name: /Approval needed\s*2/ }));
      expect(onAttentionScopeChange).toHaveBeenCalledWith("approval");
    });

    it("keeps idle read threads with pending input or snooze breakthrough in narrowed review list", () => {
      const now = 10_000;
      const idlePendingInputThread: NavigationThreadSummary = {
        ...unreadThread,
        id: "thread-pending-input",
        title: "Idle read thread needing input",
        threadStatus: "idle",
        inbox: { inInbox: false, lastSeenAt: 1_000 },
      };
      const snoozedQuestionThread: NavigationThreadSummary = {
        ...unreadThread,
        id: "thread-snoozed-question",
        title: "Snoozed thread with open question",
        threadStatus: "idle",
        inbox: { inInbox: false, lastSeenAt: 1_000 },
        snoozedAt: 5_000,
        snoozedUntil: now + 60_000,
        hasOpenQuestion: true,
      };
      const reviewThreads = [activeThread, idlePendingInputThread, snoozedQuestionThread];
      const indexRequest: NavigationQueryRequest = {
        protocol: 2,
        consumer: "main-sidebar",
        query: { kind: "directory-index" },
      };
      const lensRequest: NavigationQueryRequest = {
        protocol: 2,
        consumer: "main-sidebar",
        query: { kind: "lens", lens: "attention", attention: "review" },
      };
      const baseIndexPage = navigationQueryFixture(indexRequest, { directories, threads: reviewThreads });
      const inboxEntriesPage = navigationQueryFixture(
        { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } },
        { directories, threads: [idlePendingInputThread, snoozedQuestionThread] },
      );
      const baseLensPage = navigationQueryFixture(lensRequest, { directories, threads: reviewThreads });
      const lensPageWithEntrySignals = {
        ...baseLensPage,
        counts: { ...baseLensPage.counts, review: 2 },
        entries: inboxEntriesPage.entries.map((entry) =>
          entry.row.ref.threadId === idlePendingInputThread.id
            ? { ...entry, row: { ...entry.row, needsInput: true } }
            : entry),
      };

      render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          attentionScope="review"
          snoozeClockNow={now}
          directories={directories}
          inboxThreads={reviewThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={reviewThreads}
          onBrowseModeChange={() => undefined}
          onAttentionScopeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          pagedNavigation={{
            presentationReady: true,
            resources: new Map([
              ["directory-index", { id: "directory-index", loading: false, state: { ...createNavigationPageState(indexRequest), page: { ...baseIndexPage, counts: { ...baseIndexPage.counts, review: 2 } }, stale: false } }],
              ["lens", { id: "lens", loading: false, state: { ...createNavigationPageState(lensRequest), page: lensPageWithEntrySignals, stale: false } }],
            ]),
            directories: [],
            selectedDirectoryKeys: undefined,
            connected: true,
            invalidate: () => undefined,
            refresh: async () => undefined,
            loadMore: async () => undefined,
            rebaseline: async () => undefined,
            restart: async () => undefined,
            setVisibleAnchor: () => undefined,
          }}
        />,
      );

      const browseSection = screen.getByRole("region", { name: "Thread browser" });
      expect(within(browseSection).getByText(idlePendingInputThread.title)).toBeInTheDocument();
      expect(within(browseSection).getByText(snoozedQuestionThread.title)).toBeInTheDocument();
      expect(within(browseSection).queryByText(activeThread.title)).toBeNull();
    });

    it("re-applies the scope to a page from an owner that predates it", () => {
      // An older owner ignores `attention` and answers with the whole queue.
      const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar",
        query: { kind: "lens", lens: "attention" } };
      const indexRequest: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar",
        query: { kind: "directory-index" } };
      const population = { directories, threads: allThreads };
      const resource = (id: string, query: NavigationQueryRequest) => ({ id, loading: false,
        state: { ...createNavigationPageState(query), page: navigationQueryFixture(query, population), stale: false } });
      render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          attentionScope="review"
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={() => undefined}
          onAttentionScopeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          pagedNavigation={{ presentationReady: true, resources: new Map([
            ["directory-index", resource("directory-index", indexRequest)],
            ["lens", resource("lens", request)],
          ]), directories: [], selectedDirectoryKeys: undefined, connected: true,
            invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
            rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined }}
        />,
      );
      const browseSection = screen.getByRole("region", { name: "Thread browser" });
      expect(within(browseSection).getByText(unreadThread.title)).toBeInTheDocument();
      expect(within(browseSection).queryByText(activeThread.title)).toBeNull();
    });

    it("draws a narrowed scope with nothing in it as idle, not sweeping", () => {
      const { container } = render(
        <Sidebar
          backends={backends}
          browseMode="attention"
          attentionScope="active"
          directories={directories}
          inboxThreads={[unreadThread, idleThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={[unreadThread, idleThread]}
          onBrowseModeChange={() => undefined}
          onAttentionScopeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );
      const strip = container.querySelector(".attention-scope")!;
      expect(strip).toHaveTextContent("In progress0");
      expect(strip.querySelector(".signal-count")).toHaveAttribute("data-zero", "true");
      expect(strip.querySelector(".thinking-scanner")).toBeNull();
      expect(screen.getByText("Nothing in progress.")).toBeInTheDocument();
    });

    it("keeps focus where it was when a card row is pressed", () => {
      renderAttentionPickable();
      const tab = screen.getByRole("tab", { name: /^Attention,/ });
      act(() => tab.focus());
      const card = screen.getByRole("tooltip");
      const row = within(card).getByRole("button", { name: /To review/ });
      // Chromium focuses a pressed button; the card then closes under it.
      expect(fireEvent.mouseDown(row)).toBe(false);
      expect(fireEvent.mouseDown(within(card).getByRole("button", { name: /Show All Attention/ }))).toBe(false);
    });

    it("pushes fresh counts into a card the pointer is still resting on", async () => {
      // Turns start and end while the pointer sits on the tab, and this card
      // is where "can I quit now?" gets answered. Frozen at hover-time values
      // it would disagree with the readout directly under it, and would keep
      // claiming there is no peer work after a peer starts a turn.
      const remoteActive = {
        ...activeThread,
        id: "thread-remote-live",
        federation: {
          instanceLabel: "studio",
          ref: {
            backend: "codex" as const,
            target: { scope: "remote" as const, instanceId: "peer-1" },
            threadId: "thread-remote-live",
          },
        },
      };
      const props = (threads: typeof allThreads) => ({
        backends,
        browseMode: "inbox" as const,
        directories,
        inboxThreads: threads,
        loading: false,
        creatingThread: undefined,
        selectedItemKey: undefined,
        threads,
        onBrowseModeChange: () => undefined,
        onCreateThread: async () => undefined,
        onOpenLaunchpad: async () => undefined,
        onSelectThread: () => undefined,
      });

      const view = render(<Sidebar {...props([activeThread, unreadThread])} />);
      fireEvent.mouseEnter(screen.getByRole("tab", { name: /^Attention,/ }));
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        /In progress1/,
      );

      // A peer starts a turn without the pointer ever leaving the tab.
      view.rerender(
        <Sidebar {...props([activeThread, remoteActive, unreadThread])} />,
      );

      const card = await screen.findByRole("tooltip");
      expect(card).toHaveTextContent(/In progress elsewhere/);
      expect(card).toHaveTextContent(/Quitting leaves these running/);
    });

    it("names the machines and what quitting does once a peer is running work", async () => {
      const remoteActive = {
        ...activeThread,
        id: "thread-remote-card",
        federation: {
          instanceLabel: "studio",
          ref: {
            backend: "codex" as const,
            target: { scope: "remote" as const, instanceId: "peer-1" },
            threadId: "thread-remote-card",
          },
        },
      };
      render(
        <Sidebar
          backends={backends}
          browseMode="inbox"
          directories={directories}
          inboxThreads={[activeThread, remoteActive, unreadThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={[activeThread, remoteActive, unreadThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      fireEvent.mouseEnter(screen.getByRole("tab", { name: /^Attention,/ }));
      const card = await screen.findByRole("tooltip");
      expect(card).toHaveTextContent(/In progress here.*Quitting interrupts these/);
      expect(card).toHaveTextContent(
        /In progress elsewhere.*Quitting leaves these running/,
      );
    });
  });

  describe("Emoji filter", () => {
    const eyes = { ...updatedSinceSeenThread, id: "thread-eyes", title: "Eyes thread", reactions: ["👀"] };
    const fire = { ...sharedThread, id: "thread-fire", title: "Fire thread", threadStatus: "active" as const,
      inbox: { inInbox: false }, reactions: ["🔥"] };
    const plain = { ...updatedSinceSeenThread, id: "thread-plain", title: "Plain thread" };
    const tagged = [eyes, fire, plain];
    type FilterLens = "attention" | "drafts" | "inbox" | "recents";
    // An owner that predates the filter ignores `reactions` and answers with
    // the whole lens and no counts, which is what the fixture does.
    type FilteredProps = {
      browseMode?: FilterLens | "directories";
      threads?: NavigationThreadSummary[];
      filter?: NavigationReactionFilter;
      onChange?: (lens: FilterLens, filter: NavigationReactionFilter | undefined) => void;
      onAttentionScopeChange?: (scope: NavigationAttentionScope | undefined) => void;
      attentionReactionFacets?: NavigationReactionFacet[];
      lensReactionFacets?: NavigationReactionFacet[];
      truncatedIds?: string[];
      /** Threads holding an unsent draft: read as Drafts' rows, on its lens or off it. */
      draftIds?: string[];
    };
    // Every call reads fresh pages, as each owner read does.
    const filteredSidebar = (props: FilteredProps) => {
      const browseMode = props.browseMode ?? "attention";
      const threads = props.threads ?? tagged;
      const population = { directories, threads };
      const resources = new Map<string, NavigationWindowResource>();
      const add = (id: string, query: NavigationQueryRequest["query"], extra: Partial<NavigationQueryPage> = {}) => {
        const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query };
        const page = navigationQueryFixture(request, population);
        resources.set(id, { id, loading: false, state: { ...createNavigationPageState(request), stale: false, page: {
          ...page, ...extra,
          entries: page.entries.map((entry) => props.truncatedIds?.includes(entry.row.ref.threadId)
            ? { ...entry, row: { ...entry.row, reactionsTruncated: true } } : entry),
        } } });
      };
      add("directory-index", { kind: "directory-index" }, {
        ...(props.attentionReactionFacets ? { attentionReactionFacets: props.attentionReactionFacets } : {}),
        ...(props.lensReactionFacets ? { lensReactionFacets: props.lensReactionFacets } : {}),
      });
      if (browseMode === "attention") add("lens", { kind: "lens", lens: "attention" });
      if (browseMode === "inbox" || browseMode === "recents") {
        add(PINNED_GROUP_RESOURCE_ID, { kind: "lens", lens: browseMode, roots: "pinned" });
        add("lens", { kind: "lens", lens: browseMode, roots: "unpinned" });
      }
      const draftIds = props.draftIds ?? [];
      if (draftIds.length) {
        add(browseMode === "drafts" ? "drafts:0" : `${DRAFT_REACTIONS_RESOURCE_PREFIX}0`, { kind: "exact",
          identities: draftIds.map((threadId) => ({ backend: "codex" as const, threadId })), includeAncestry: true, settled: "exclude" });
      }
      return (
        <Sidebar
          backends={backends}
          browseMode={browseMode}
          directories={directories}
          draftThreadKeys={Object.fromEntries(draftIds.map((id) => [`codex:${id}`, true]))}
          inboxThreads={threads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={threads}
          reactionFilter={props.filter}
          onReactionFilterChange={props.onChange ?? (() => undefined)}
          onAttentionScopeChange={props.onAttentionScopeChange ?? (() => undefined)}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          pagedNavigation={{ presentationReady: true, resources, directories: [], selectedDirectoryKeys: undefined, connected: true,
            invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
            rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined }}
        />
      );
    };
    const renderFiltered = (props: FilteredProps) => render(filteredSidebar(props));
    // Focus opens a lens card at once; the pointer waits out its delay
    // (`lens-card-hover.test.tsx`).
    const openCard = (tab: RegExp = /^Attention,/) => {
      fireEvent.focus(screen.getByRole("tab", { name: tab }));
      return screen.getByRole("tooltip");
    };
    const emojiSection = (card: HTMLElement) => within(card).getByRole("group", { name: "Emoji: any of" });
    const chipIn = (container: HTMLElement, emoji: string) => within(container)
      .getByRole("button", { name: new RegExp(`^${emoji}:`) });
    const chipFaces = (card: HTMLElement) => within(emojiSection(card)).getAllByRole("button")
      .map((button) => button.textContent);
    const browseSection = () => screen.getByRole("region", { name: "Thread browser" });
    const shownTitles = (threads: readonly { title: string }[]) => threads
      .filter((thread) => within(browseSection()).queryByText(thread.title) !== null).map((thread) => thread.title);

    it("offers the emoji on the Attention card and nowhere else while nothing is selected", () => {
      renderFiltered({});
      // No strip in the list: the filter lives on the card.
      expect(screen.queryByTestId("emoji-filter")).toBeNull();
      const card = emojiSection(openCard());
      expect(chipIn(card, "👀")).toHaveAccessibleName("👀: 1 thread, not filtered. Click to show only these.");
      expect(chipIn(card, "🔥")).toHaveAttribute("tabindex", "-1");
    });

    it("cycles a chip on the card, adds includes with OR, keeps the card open, and clears", () => {
      const onChange = vi.fn();
      renderFiltered({ filter: { include: ["👀"] }, onChange });
      const card = openCard();
      fireEvent.click(chipIn(card, "🔥"));
      expect(onChange).toHaveBeenLastCalledWith("attention", { include: ["👀", "🔥"] });
      // A chip press keeps focus on the tab, and the card stays up.
      expect(fireEvent.mouseDown(chipIn(card, "👀"))).toBe(false);
      fireEvent.click(chipIn(card, "👀"));
      expect(onChange).toHaveBeenLastCalledWith("attention", { exclude: ["👀"] });
      expect(screen.getByRole("tooltip")).toBe(card);
      fireEvent.click(within(card).getByRole("button", { name: "Clear" }));
      expect(onChange).toHaveBeenLastCalledWith("attention", undefined);
    });

    it("lists only the selection, re-applied to an older owner's page, with the line over the list", () => {
      const onChange = vi.fn();
      renderFiltered({ filter: { include: ["👀"] }, onChange });
      expect(shownTitles(tagged)).toEqual([eyes.title]);
      expect(screen.getByRole("tab", { name: /^Attention,/ })).toHaveAccessibleName(/filtered by emoji$/);
      // The line over the list is the keyboard's way to the filter.
      const line = screen.getByRole("group", { name: "Emoji filter" });
      expect(chipIn(line, "👀")).toHaveAccessibleName("👀: 1 thread, showing only these. Click to hide these instead.");
      expect(chipIn(line, "👀")).not.toHaveAttribute("tabindex");
      expect(within(line).queryByRole("button", { name: /^🔥:/ })).toBeNull();
      fireEvent.click(within(line).getByRole("button", { name: "Clear" }));
      expect(onChange).toHaveBeenLastCalledWith("attention", undefined);
    });

    it("shows the owner's counts on the card from any lens, and Show All Attention drops the selection", () => {
      const onChange = vi.fn();
      const onAttentionScopeChange = vi.fn();
      renderFiltered({ browseMode: "inbox", attentionReactionFacets: [{ emoji: "🔥", count: 9 }, { emoji: "👀", count: 4 }],
        onChange, onAttentionScopeChange });
      const card = openCard();
      expect(chipFaces(card)).toEqual(["🔥9", "👀4"]);
      fireEvent.click(chipIn(card, "🔥"));
      expect(onChange).toHaveBeenLastCalledWith("attention", { include: ["🔥"] });
      cleanup();
      renderFiltered({ filter: { include: ["🔥"] }, onChange, onAttentionScopeChange });
      fireEvent.click(within(openCard()).getByRole("button", { name: /Show All Attention/ }));
      expect(onChange).toHaveBeenLastCalledWith("attention", undefined);
      expect(onAttentionScopeChange).toHaveBeenLastCalledWith(undefined);
    });

    it("keeps a chip for a selected emoji no thread carries, and offers Clear when nothing matches", () => {
      const onChange = vi.fn();
      renderFiltered({ filter: { include: ["🧊"] }, onChange });
      expect(chipIn(screen.getByRole("group", { name: "Emoji filter" }), "🧊")).toHaveTextContent("🧊0");
      expect(within(browseSection()).getByText("No threads here match these emoji.")).toBeInTheDocument();
      const clears = within(browseSection()).getAllByRole("button", { name: "Clear" });
      fireEvent.click(clears.at(-1)!);
      expect(onChange).toHaveBeenLastCalledWith("attention", undefined);
    });

    it("keeps a row the owner matched when its reaction list was cut short", () => {
      // The owner saw all of this thread's emoji; the row carries only the
      // first ones, so the viewer cannot overrule the owner on it.
      renderFiltered({ filter: { include: ["🧊"] }, truncatedIds: [eyes.id] });
      expect(shownTitles(tagged)).toEqual([eyes.title]);
    });

    // The promise, whatever the older owner's page holds: every lens member
    // the chips admit is drawn, and nothing else is drawn except the subtree
    // of an admitted thread, which its tray carries as context (as the tray's
    // own unfiltered children read does on a current owner). A sub-thread
    // whose parent the viewer filters away must still be drawn: filed under
    // that parent's tray it would never render. Updated draws its Pinned group
    // and its list; Drafts' members are its drafts, so a thread without one
    // is never admitted. Rendered, so few runs; widen locally.
    it("draws every admitted thread, and others only inside an admitted thread's tray", () => {
      const EMOJI = ["👀", "🔥"] as const;
      const node = fc.record({
        reactions: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 2 }),
        parent: fc.option(fc.nat({ max: 3 }), { nil: undefined }),
        pinned: fc.boolean(),
        draft: fc.boolean(),
      });
      const selection = fc.constantFrom<NavigationReactionFilter>({ include: ["👀"] }, { exclude: ["👀"] }, { include: ["👀", "🔥"] });
      const lens = fc.constantFrom<FilterLens>("attention", "inbox", "drafts");
      fc.assert(fc.property(fc.array(node, { minLength: 1, maxLength: 5 }), selection, lens, (nodes, filter, browseMode) => {
        cleanup();
        const threads = nodes.map((spec, index) => ({
          ...updatedSinceSeenThread, id: `thread-m${index}`, title: `Model thread ${index}`,
          ...(spec.reactions.length ? { reactions: spec.reactions } : {}),
          ...(browseMode === "inbox" && spec.pinned ? { pinnedRank: `r${index}` } : {}),
          ...(spec.parent !== undefined && spec.parent < index
            ? { parentThreadId: `thread-m${spec.parent}`, parentThreadBackend: "codex" as const } : {}),
        }));
        const drafted = new Set(threads.filter((_, index) => nodes[index]!.draft).map((thread) => thread.id));
        renderFiltered({ browseMode, threads, filter, draftIds: browseMode === "drafts" ? [...drafted] : undefined });
        const admits = (thread: (typeof threads)[number]) => {
          const carried: readonly string[] = thread.reactions ?? [];
          return (browseMode !== "drafts" || drafted.has(thread.id))
            && !(filter.exclude ?? []).some((emoji) => carried.includes(emoji))
            && (!filter.include?.length || filter.include.some((emoji) => carried.includes(emoji)));
        };
        const shown = new Set(threads.filter((thread) => within(browseSection()).queryByText(thread.title) !== null)
          .map((thread) => thread.id));
        const byId = new Map(threads.map((thread) => [thread.id, thread]));
        const admittedAncestor = (thread: (typeof threads)[number]): boolean => {
          const parent = "parentThreadId" in thread ? byId.get(thread.parentThreadId as string) : undefined;
          return Boolean(parent && (admits(parent) || admittedAncestor(parent)));
        };
        expect({
          browseMode,
          hidden: threads.filter((thread) => admits(thread) && !shown.has(thread.id)).map((thread) => thread.id),
          stray: threads.filter((thread) => shown.has(thread.id) && !admits(thread) && !admittedAncestor(thread))
            .map((thread) => thread.id),
        }).toEqual({ browseMode, hidden: [], stray: [] });
      }), { numRuns: 5 });
    });

    it("draws a sub-thread whose parent the viewer's filter hides", () => {
      // Shrunk counterexample: with "hide 👀", an older owner's page files the
      // emoji-less child under its 👀 parent; once the viewer dropped the
      // parent, the child had no tray to render in and vanished.
      const parent = { ...updatedSinceSeenThread, id: "thread-p", title: "Tagged parent", reactions: ["👀"] };
      const child = { ...updatedSinceSeenThread, id: "thread-c", title: "Untagged child",
        parentThreadId: parent.id, parentThreadBackend: "codex" as const };
      renderFiltered({ threads: [parent, child, plain], filter: { exclude: ["👀"] } });
      expect(shownTitles([parent, child, plain])).toEqual([child.title, plain.title]);
    });

    it("adds no emoji section to the card while no Attention thread has an emoji", () => {
      renderFiltered({ threads: [plain] });
      expect(within(openCard()).queryByRole("group", { name: "Emoji: any of" })).toBeNull();
    });

    // Each owner read hands the sidebar new page objects, though most change
    // nothing a card shows. An open card is rebuilt and pushed into its
    // portal only when its own content moves.
    it.each(["Attention", "Drafts", "Updated", "Created", "Directories"])(
      "pushes nothing into the open %s card while equal pages arrive", (name) => {
        const threads = [...tagged, { ...plain, id: "thread-drafted", title: "Drafted", reactions: ["🧊"] }];
        const props: FilteredProps = { browseMode: "inbox", threads, draftIds: ["thread-drafted"],
          attentionReactionFacets: [{ emoji: "🔥", count: 1 }], lensReactionFacets: [{ emoji: "👀", count: 1 }] };
        const { rerender } = render(filteredSidebar(props));
        openCard(new RegExp(`^${name}`));
        const before = snapshotRendererUpdates().counts[RendererUpdateEvent.tooltipUpdate]!;
        for (let read = 0; read < 10; read++) {
          rerender(filteredSidebar({ ...props, attentionReactionFacets: [{ emoji: "🔥", count: 1 }],
            lensReactionFacets: [{ emoji: "👀", count: 1 }] }));
        }
        expect(snapshotRendererUpdates().counts[RendererUpdateEvent.tooltipUpdate]! - before).toBe(0);
        // A count that moves is pushed once.
        if (name === "Updated" || name === "Created") {
          rerender(filteredSidebar({ ...props, lensReactionFacets: [{ emoji: "👀", count: 2 }] }));
          expect(snapshotRendererUpdates().counts[RendererUpdateEvent.tooltipUpdate]! - before).toBe(1);
        }
      },
    );

    describe("Updated and Created", () => {
      it("offer the owner's shared counts on both cards, from any lens", () => {
        renderFiltered({ attentionReactionFacets: [{ emoji: "🔥", count: 1 }],
          lensReactionFacets: [{ emoji: "👀", count: 7 }, { emoji: "🔥", count: 3 }] });
        expect(chipFaces(openCard(/^Updated/))).toEqual(["👀7", "🔥3"]);
        expect(chipFaces(openCard(/^Created/))).toEqual(["👀7", "🔥3"]);
        // Attention's card keeps its own counts.
        expect(chipFaces(openCard())).toEqual(["🔥1"]);
      });

      it("count the loaded list when the owner sends no counts", () => {
        renderFiltered({ browseMode: "inbox" });
        expect(chipFaces(openCard(/^Updated/))).toEqual(["👀1", "🔥1"]);
        expect(chipFaces(openCard(/^Created/))).toEqual(["👀1", "🔥1"]);
      });

      it("open their own lens from a chip on another lens, leaving the card up", () => {
        const onChange = vi.fn();
        renderFiltered({ browseMode: "inbox", filter: { include: ["👀"] }, onChange,
          lensReactionFacets: [{ emoji: "👀", count: 1 }, { emoji: "🔥", count: 1 }] });
        // The selection is Updated's: Created's card shows it on no chip.
        const created = openCard(/^Created/);
        expect(chipIn(created, "👀")).toHaveAttribute("data-emoji-filter-state", "neutral");
        expect(within(created).queryByRole("button", { name: "Clear" })).toBeNull();
        fireEvent.click(chipIn(created, "🔥"));
        expect(onChange).toHaveBeenLastCalledWith("recents", { include: ["🔥"] });
        expect(screen.getByRole("tooltip")).toBe(created);
        // On its own card, the chips cycle the selection in place.
        const updated = openCard(/^Updated/);
        expect(chipIn(updated, "👀")).toHaveAttribute("data-emoji-filter-state", "include");
        fireEvent.click(chipIn(updated, "👀"));
        expect(onChange).toHaveBeenLastCalledWith("inbox", { exclude: ["👀"] });
        fireEvent.click(chipIn(updated, "🔥"));
        expect(onChange).toHaveBeenLastCalledWith("inbox", { include: ["👀", "🔥"] });
      });

      it("filter the Pinned group and the list, with the line over the list", () => {
        const onChange = vi.fn();
        const pinnedEyes = { ...eyes, id: "thread-pin-eyes", title: "Pinned eyes", pinnedRank: "a" };
        const pinnedPlain = { ...plain, id: "thread-pin-plain", title: "Pinned plain", pinnedRank: "b" };
        const threads = [pinnedEyes, pinnedPlain, ...tagged];
        renderFiltered({ browseMode: "recents", threads, filter: { include: ["👀"] }, onChange });
        expect(shownTitles(threads)).toEqual([pinnedEyes.title, eyes.title]);
        expect(screen.getByRole("tab", { name: /^Created/ })).toHaveAccessibleName("Created, filtered by emoji");
        const line = screen.getByRole("group", { name: "Emoji filter" });
        expect(chipIn(line, "👀")).toHaveTextContent("👀2");
        fireEvent.click(chipIn(line, "👀"));
        expect(onChange).toHaveBeenLastCalledWith("recents", { exclude: ["👀"] });
        fireEvent.click(within(line).getByRole("button", { name: "Clear" }));
        expect(onChange).toHaveBeenLastCalledWith("recents", undefined);
        cleanup();
        renderFiltered({ browseMode: "recents", threads, filter: { exclude: ["👀"] } });
        expect(shownTitles(threads)).toEqual([pinnedPlain.title, fire.title, plain.title]);
      });
    });

    describe("Drafts", () => {
      // A drafted sub-thread under a parent with no draft of its own: the
      // Drafts lens draws the parent for context.
      const parent = { ...sharedThread, id: "thread-draft-parent", title: "Context parent", inbox: { inInbox: false },
        reactions: ["👀"] };
      const drafted = { ...sharedThread, id: "thread-draft-child", title: "Drafted child", inbox: { inInbox: false },
        reactions: ["🔥"], parentThreadId: parent.id, parentThreadBackend: "codex" as const };
      const draftedPlain = { ...plain, id: "thread-draft-plain", title: "Drafted plain", inbox: { inInbox: false } };
      const threads = [parent, drafted, draftedPlain, eyes];
      const draftIds = [drafted.id, draftedPlain.id];

      it("count the drafted threads and their emoji on the card, from any lens", () => {
        renderFiltered({ browseMode: "inbox", threads, draftIds });
        const card = openCard(/^Drafts/);
        expect(card.querySelector(".attention-card__caption"))
          .toHaveTextContent("Threads with a reply you started and never sent");
        expect(within(card).getByText("Threads with unsent drafts").closest(".attention-card__row"))
          .toHaveTextContent("Threads with unsent drafts2");
        // Only drafts count: not the parent drawn for context, nor any other thread.
        expect(chipFaces(card)).toEqual(["🔥1"]);
      });

      it("open Drafts from a chip on its card", () => {
        const onChange = vi.fn();
        renderFiltered({ browseMode: "inbox", threads, draftIds, onChange });
        const card = openCard(/^Drafts/);
        fireEvent.click(chipIn(card, "🔥"));
        expect(onChange).toHaveBeenLastCalledWith("drafts", { include: ["🔥"] });
        expect(screen.getByRole("tooltip")).toBe(card);
      });

      it("list only the drafts the selection admits, each as its own row", () => {
        renderFiltered({ browseMode: "drafts", threads, draftIds, filter: { include: ["🔥"] } });
        expect(shownTitles(threads)).toEqual([drafted.title]);
        expect(screen.getByRole("group", { name: "Emoji filter" })).toBeInTheDocument();
        cleanup();
        renderFiltered({ browseMode: "drafts", threads, draftIds, filter: { exclude: ["🔥"] } });
        expect(shownTitles(threads)).toEqual([draftedPlain.title]);
        cleanup();
        // The parent's emoji is no draft's, so it matches nothing here.
        renderFiltered({ browseMode: "drafts", threads, draftIds, filter: { include: ["👀"] } });
        expect(shownTitles(threads)).toEqual([]);
        expect(within(browseSection()).getByText("No threads here match these emoji.")).toBeInTheDocument();
      });
    });
  });

  describe("Drafts lens", () => {
    const draftThread = {
      ...sharedThread,
      id: "thread-with-draft",
      title: "Thread with a draft",
      inbox: { inInbox: false },
    };
    const plainThread = {
      ...sharedThread,
      id: "thread-without-draft",
      title: "Thread without a draft",
      inbox: { inInbox: false },
    };
    const allThreads = [draftThread, plainThread];
    // Keyed exactly as `buildThreadIdentityKey` builds it — the same string
    // ThreadRow looks its chip up under.
    const draftThreadKeys = {
      [`${draftThread.source}:${draftThread.id}`]: true,
    };

    const renderDrafts = (
      browseMode: "drafts" | "inbox" = "drafts",
      onBrowseModeChange = vi.fn(),
    ) =>
      render(
        <Sidebar
          backends={backends}
          browseMode={browseMode}
          directories={directories}
          draftThreadKeys={draftThreadKeys}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={onBrowseModeChange}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

    it("explains where a filed unsent draft can be resumed", () => {
      render(<Sidebar backends={backends} browseMode="drafts" directories={directories} draftThreadKeys={draftThreadKeys}
        inboxThreads={[]} threads={[{ ...draftThread, settledAt: 1 }]} loading={false}
        onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined} />);
      expect(screen.getByRole("tab", { name: "Drafts, 1 thread with an unsent draft" })).toBeInTheDocument();
      expect(screen.getByText(/under Settled in its project to resume its draft/)).toBeInTheDocument();
    });

    it("lists only threads holding unsent composer text", () => {
      renderDrafts();

      const browseSection = screen.getByRole("region", {
        name: "Thread browser",
      });
      const rows = within(browseSection as HTMLElement).getAllByRole("button", {
        name: /Thread with a draft|Thread without a draft/i,
      });
      expect(rows.map((row) => threadCard(row).textContent)).toEqual([
        expect.stringContaining("Thread with a draft"),
      ]);
    });

    it("marks the drafted row with a Draft chip in every lens", () => {
      renderDrafts("inbox");

      const browseSection = screen.getByRole("region", {
        name: "Thread browser",
      });
      // The chip is a sibling of the row's open button, so assert against
      // the whole row shell rather than the button.
      const rowFor = (title: string): HTMLElement => {
        const button = within(browseSection as HTMLElement).getByRole(
          "button",
          { name: new RegExp(title, "i") },
        );
        const shell = button.closest(".thread-row-shell");
        expect(shell).not.toBeNull();
        return shell as HTMLElement;
      };

      expect(
        rowFor("Thread with a draft").querySelector(
          '[data-thread-draft="unsent"]',
        ),
      ).toBeInTheDocument();
      expect(
        rowFor("Thread without a draft").querySelector(
          '[data-thread-draft="unsent"]',
        ),
      ).toBeNull();
    });

    it("switches to the lens from its tab", () => {
      const onBrowseModeChange = vi.fn();
      renderDrafts("inbox", onBrowseModeChange);

      const tab = screen.getByRole("tab", { name: /^Drafts,/ });
      expect(tab).toHaveAttribute("aria-selected", "false");
      fireEvent.click(tab);
      expect(onBrowseModeChange).toHaveBeenCalledWith("drafts");
    });

    it("explains the lens in its card, including the count", async () => {
      renderDrafts();

      fireEvent.mouseEnter(screen.getByRole("tab", { name: /^Drafts,/ }));
      expect((await screen.findByRole("tooltip")).textContent).toBe(
        "DraftsThreads with a reply you started and never sent"
          + "Threads with unsent drafts1Show Drafts  (Ctrl+Alt+2)",
      );
    });

    it("counts the drafted threads on its tab", () => {
      const secondDraftThread = {
        ...sharedThread,
        id: "second-thread-with-draft",
        title: "Second thread with a draft",
        inbox: { inInbox: false },
      };

      render(
        <Sidebar
          backends={backends}
          browseMode="inbox"
          directories={directories}
          draftThreadKeys={{
            ...draftThreadKeys,
            [`${secondDraftThread.source}:${secondDraftThread.id}`]: true,
          }}
          inboxThreads={[...allThreads, secondDraftThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={[...allThreads, secondDraftThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      const tab = screen.getByRole("tab", {
        name: "Drafts, 2 threads with unsent drafts",
      });
      expect(tab.querySelector(".lens-switch__count")).toHaveTextContent("2");
    });

    // The label must never contain "reply": `getByLabel` is a substring match
    // in Playwright, and 31 specs across 23 files drive the composer with
    // `getByLabel("Reply")` — a tab that matches makes every one of them a
    // strict-mode violation as soon as a thread has a draft. Desktop E2E is
    // the only suite that catches it (Testing Library matches names exactly),
    // so guard the wording here, where it costs nothing. See "E2E Locator
    // Hygiene Around Global Chrome" in apps/desktop/AGENTS.md.
    //
    // Asserted at ONE draft, not two: "replies" contains no "reply", so the
    // plural can never trip the substring match. The singular is the whole
    // hazard — "1 unsent reply" is the exact label that broke E2E — and a
    // guard sitting on the plural would have watched it ship.
    it('keeps "reply" out of the tab label at the singular count', () => {
      renderDrafts();

      // Matched loosely on purpose: pinning the exact string here would make a
      // reworded label fail on the lookup, and the reader would never see
      // which rule the new wording broke.
      const tab = screen.getByRole("tab", { name: /^Drafts,/ });
      expect(tab.getAttribute("aria-label")).not.toMatch(/reply/i);
    });

    it("drops the count entirely when nothing is half-written", () => {
      render(
        <Sidebar
          backends={backends}
          browseMode="inbox"
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      // No badge at all — not a greyed "0". An absent count is how this lens
      // says "no drafts"; a zero would be one more number to read past.
      const tab = screen.getByRole("tab", {
        name: "Drafts, No threads with unsent drafts",
      });
      expect(tab.querySelector(".lens-switch__count")).toBeNull();
    });

    it("shows an empty state when nothing is half-written", () => {
      render(
        <Sidebar
          backends={backends}
          browseMode="drafts"
          directories={directories}
          inboxThreads={allThreads}
          loading={false}
          creatingThread={undefined}
          selectedItemKey={undefined}
          threads={allThreads}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );

      // "replies", not "drafts": launchpad composer text is equally unsent
      // but has no thread row, so the lens must not claim it covers it.
      expect(screen.getByText("No unsent replies.")).toBeInTheDocument();
    });
  });

  it("renders Inbox as the updated-activity thread lens", () => {
    const onBrowseModeChange = vi.fn();

    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[updatedSinceSeenThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread, updatedSinceSeenThread]}
        onBrowseModeChange={onBrowseModeChange}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    expect(screen.getByRole("tab", { name: "Updated" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Created" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(screen.getByRole("button", { name: /Updated thread/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Created" }));

    expect(onBrowseModeChange).toHaveBeenCalledWith("recents");
  });

  it("renders Recents from the creation-time thread order", () => {
    const updatedLater = {
      ...sharedThread,
      id: "updated-later",
      title: "Updated later",
      createdAt: 1_000,
      updatedAt: 9_000,
      inbox: { inInbox: false },
    };
    const createdLater = {
      ...sharedThread,
      id: "created-later",
      title: "Created later",
      createdAt: 2_000,
      updatedAt: 2_000,
      inbox: { inInbox: false },
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[updatedLater, createdLater]}
        recentThreads={[createdLater, updatedLater]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[updatedLater, createdLater]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const rows = within(browseSection as HTMLElement).getAllByRole("button", {
      name: /Updated later|Created later/i,
    });
    expect(rows.map((row) => threadCard(row).textContent)).toEqual([
      expect.stringContaining("Created later"),
      expect.stringContaining("Updated later"),
    ]);
  });

  it("opens thread actions from the row overflow button", async () => {
    const onArchiveThread = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={onArchiveThread}
      />
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open thread actions" })
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Archive Thread" }));
    });

    expect(onArchiveThread).toHaveBeenCalledWith(sharedThread);
  });

  it("requests composer focus on Escape from the open thread row", async () => {
    const onRequestComposerFocus = vi.fn();
    const onSelectThread = vi.fn();
    const otherThread = { ...sharedThread, id: "thread-2", title: "Other thread" };
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread, otherThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread, otherThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onRequestComposerFocus={onRequestComposerFocus}
        onSelectThread={onSelectThread}
      />,
    );
    const otherRow = screen.getByRole("button", { name: otherThread.title });
    otherRow.focus();
    fireEvent.keyDown(otherRow, { key: "Escape" });

    const openRow = screen.getByRole("button", { name: sharedThread.title });
    openRow.focus();
    fireEvent.keyDown(openRow, { key: "Escape", shiftKey: true });
    expect(onRequestComposerFocus).not.toHaveBeenCalled();

    fireEvent.keyDown(openRow, { key: "Escape" });
    await waitFor(() => expect(onRequestComposerFocus).toHaveBeenCalledExactlyOnceWith(openRow));
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  it("dismisses Find before Escape can hand off the open row's focus", () => {
    const onRequestComposerFocus = vi.fn();
    function SidebarWithFind() {
      const transcriptRef = useRef<HTMLDivElement>(null);
      const [findOpen, setFindOpen] = useState(true);
      return (
        <>
          <Sidebar
            backends={backends}
            browseMode="recents"
            directories={directories}
            inboxThreads={[sharedThread]}
            loading={false}
            selectedItemKey="codex:thread-1"
            threads={[sharedThread]}
            onBrowseModeChange={() => undefined}
            onCreateThread={async () => undefined}
            onOpenLaunchpad={async () => undefined}
            onRequestComposerFocus={onRequestComposerFocus}
            onSelectThread={() => undefined}
          />
          <div ref={transcriptRef} />
          {findOpen && <ThreadFindBar containerRef={transcriptRef} onClose={() => setFindOpen(false)} />}
        </>
      );
    }
    render(<SidebarWithFind />);
    const find = screen.getByRole("search", { name: "Find in thread" });
    const openRow = screen.getByRole("button", { name: sharedThread.title });
    act(() => openRow.focus());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    fireEvent.keyDown(openRow, { key: "Escape" });
    act(() => vi.advanceTimersByTime(0));
    expect(find).not.toBeInTheDocument();
    expect(openRow).toHaveFocus();
    expect(onRequestComposerFocus).not.toHaveBeenCalled();

    fireEvent.keyDown(openRow, { key: "Escape" });
    act(() => vi.advanceTimersByTime(0));
    expect(onRequestComposerFocus).toHaveBeenCalledExactlyOnceWith(openRow);
  });

  it("asks for composer focus on selection only after a real mouse press on the row", () => {
    const onSelectThread = vi.fn();
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={onSelectThread}
      />,
    );
    const row = screen.getByRole("button", { name: sharedThread.title });

    fireEvent.pointerDown(row, { pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(row, { pointerType: "mouse", button: 0 });
    fireEvent.click(row, { detail: 1 });
    expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
      focusComposer: true,
      focusOrigin: row,
    });

    // Enter or Space on the focused row: a click with no pointerdown.
    fireEvent.click(row, { detail: 0 });
    expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
      focusComposer: false,
    });

    // Assistive technology that synthesizes a mouse click sends no
    // pointerdown either, even when it reports a click count.
    fireEvent.click(row, { detail: 1 });
    expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
      focusComposer: false,
    });

    fireEvent.pointerDown(row, { pointerType: "pen" });
    fireEvent.click(row, { detail: 1 });
    expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
      focusComposer: false,
    });

    fireEvent.pointerDown(row, { pointerType: "touch" });
    fireEvent.click(row, { detail: 1 });
    expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
      focusComposer: false,
    });

    // A context-menu press is never a primary selection, even if an
    // assistive-technology click later targets the same row.
    fireEvent.pointerDown(row, { pointerType: "mouse", button: 2 });
    fireEvent.click(row, { detail: 1 });
    expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
      focusComposer: false,
    });

    fireEvent.pointerDown(row, { pointerType: "mouse", button: 0 });
    fireEvent.click(row, { detail: 1, metaKey: true });
    fireEvent.click(row, { detail: 1 });
    expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
      focusComposer: false,
    });
    expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull();
  });

  it.each([".thread-row", ".thread-row__chips", ".thread-row__status-indicator"])("anchors a mouse selection from %s to the row's open button", (selector) => {
    const onSelectThread = vi.fn();
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={onSelectThread}
      />,
    );
    const openButton = screen.getByRole("button", { name: sharedThread.title });
    const row = openButton.closest(".thread-row")!;
    const target = selector === ".thread-row" ? row : row.querySelector(selector)!;
    expect(target).not.toBeNull();
    fireEvent.pointerDown(target, { pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(target, { pointerType: "mouse", button: 0 });
    fireEvent.click(target, { detail: 1 });
    expect(onSelectThread).toHaveBeenCalledExactlyOnceWith(sharedThread, {
      focusComposer: true,
      focusOrigin: openButton,
    });
    expect(openButton).toHaveFocus();
  });

  it("supports Cmd, Shift, and Cmd+Shift thread selections for batch actions", async () => {
    const copyText = vi.fn(async () => undefined);
    const onArchiveThread = vi.fn(async () => undefined);
    const onReorderThreadPins = vi.fn(async () => undefined);
    const onSelectThread = vi.fn();
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: { copyText },
    });

    const firstThread = {
      ...sharedThread,
      id: "thread-first",
      title: "First batch thread",
      linkedDirectories: [
        {
          ...sharedThread.linkedDirectories[0]!,
          path: "/tmp/project-first",
          worktreePath: "/tmp/worktree-first",
        },
      ],
    };
    const secondThread = {
      ...sharedThread,
      id: "thread-second",
      title: "Second batch thread",
      linkedDirectories: [
        {
          ...sharedThread.linkedDirectories[0]!,
          path: "/tmp/project-second",
          worktreePath: "/tmp/worktree-second",
        },
      ],
    };
    const thirdThread = {
      ...sharedThread,
      id: "thread-third",
      title: "Third batch thread",
      linkedDirectories: [],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[firstThread, secondThread, thirdThread]}
        loading={false}
        selectedItemKey={threadSummaryIdentityKey(firstThread)}
        threads={[firstThread, secondThread, thirdThread]}
        onArchiveThread={onArchiveThread}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={onSelectThread}
      />,
    );

    const firstButton = screen.getByRole("button", {
      name: "First batch thread",
    });
    const secondButton = screen.getByRole("button", {
      name: "Second batch thread",
    });
    const thirdButton = screen.getByRole("button", {
      name: "Third batch thread",
    });

    fireEvent.click(firstButton);
    fireEvent.click(thirdButton, { metaKey: true });
    expect(firstButton).toHaveAttribute("aria-pressed", "true");
    expect(secondButton).toHaveAttribute("aria-pressed", "false");
    expect(thirdButton).toHaveAttribute("aria-pressed", "true");

    // Shift replaces the set with the range from the Cmd-click anchor; adding
    // Cmd keeps that range alongside the existing selection.
    fireEvent.click(secondButton, { shiftKey: true });
    expect(firstButton).toHaveAttribute("aria-pressed", "false");
    expect(secondButton).toHaveAttribute("aria-pressed", "true");
    expect(thirdButton).toHaveAttribute("aria-pressed", "true");
    expect(firstButton).toHaveAttribute("aria-current", "true");
    expect(threadCard(firstButton)).toHaveClass("is-selected");
    expect(threadCard(firstButton)).not.toHaveClass("is-batch-selected");
    expect(threadCard(secondButton)).toHaveClass("is-batch-selected");
    expect(threadCard(secondButton)).not.toHaveClass("is-selected");

    fireEvent.click(firstButton, { metaKey: true, shiftKey: true });
    expect(firstButton).toHaveAttribute("aria-pressed", "true");
    expect(secondButton).toHaveAttribute("aria-pressed", "true");
    expect(thirdButton).toHaveAttribute("aria-pressed", "true");
    expect(onSelectThread).toHaveBeenCalledTimes(1);
    expect(onSelectThread).toHaveBeenCalledWith(firstThread, {
      focusComposer: false,
    });

    fireEvent.contextMenu(secondButton, { clientX: 48, clientY: 64 });
    const menu = screen.getByRole("menu", {
      name: "Actions for 3 threads selected",
    });
    expect(within(menu).getByRole("menuitem", { name: "Pin 3 Threads" })).toBeInTheDocument();
    expect(
      within(menu).getByRole("menuitem", { name: "Archive 3 Threads" }),
    ).toBeInTheDocument();

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Copy Thread Paths" }),
    );
    expect(copyText).toHaveBeenCalledWith(
      ["/tmp/worktree-first", "/tmp/worktree-second"].join("\n"),
    );

    fireEvent.contextMenu(secondButton, { clientX: 48, clientY: 64 });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Archive 3 Threads" }),
      );
    });
    expect(onArchiveThread).toHaveBeenCalledWith(firstThread);
    expect(onArchiveThread).toHaveBeenCalledWith(secondThread);
    expect(onArchiveThread).toHaveBeenCalledWith(thirdThread);
  });

  it("archives the menu target and the next Cmd-clicked row while a different thread stays open", async () => {
    const [open, target, added] = ["Open", "Menu target", "Added"].map((title, index) => ({
      ...sharedThread, id: `thread-${index}`, title,
    }));
    const threads = [open!, target!, added!];
    const onArchiveThread = vi.fn(async () => undefined);
    const onSelectThread = vi.fn();
    render(<Sidebar backends={backends} browseMode="recents" directories={directories}
      inboxThreads={threads} threads={threads} loading={false} selectedItemKey={threadSummaryIdentityKey(open!)}
      onArchiveThread={onArchiveThread} onSelectThread={onSelectThread} onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />);

    const row = (title: string) => screen.getByRole("button", { name: title });
    fireEvent.contextMenu(row("Menu target"));
    pressEscape();
    fireEvent.click(row("Added"), { metaKey: true });
    expect(threadCard(row("Open"))).toHaveClass("is-selected");
    expect(threadCard(row("Menu target"))).not.toHaveClass("is-selected");
    expect(onSelectThread).not.toHaveBeenCalled();

    fireEvent.contextMenu(row("Added"));
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "Archive 2 Threads" })); });
    expect(onArchiveThread.mock.calls).toEqual([[target], [added]]);
  });

  it("settles a selection beside its Archive, a tray once, and skips a working thread", async () => {
    // A selection offered Archive and Unlink but no Settle.
    const [parent, child, root, busy] = ["Parent", "Child", "Root", "Busy"].map((title, index) => ({
      ...sharedThread, id: `thread-${index}`, title, updatedAt: sharedThread.updatedAt - index,
      inbox: { inInbox: false },
    })) as [NavigationThreadSummary, NavigationThreadSummary, NavigationThreadSummary, NavigationThreadSummary];
    const threads = [parent, { ...child, parentThreadId: parent.id }, root, { ...busy, threadStatus: "active" as const }];
    const refused = new Set<string>();
    const onSetThreadSettled = vi.fn(async (
      thread: NavigationThreadSummary, _settled: boolean, _options?: { keepError?: boolean },
    ) => ({ backend: thread.source, threadId: thread.id,
      ...(refused.has(thread.id) ? { refusal: "subthread-working" as const } : { settledAt: 5 }) }));
    render(<Sidebar backends={backends} browseMode="recents" directories={directories}
      inboxThreads={threads} threads={threads} loading={false}
      onArchiveThread={async () => undefined} onSetThreadSettled={onSetThreadSettled}
      onSetThreadParent={async () => undefined}
      onSelectThread={() => undefined} onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />);

    const row = (title: string) => screen.getByRole("button", { name: title });
    for (const title of ["Parent", "Child", "Root", "Busy"]) fireEvent.click(row(title), { metaKey: true });
    fireEvent.contextMenu(row("Root"));
    const menu = screen.getByRole("menu", { name: "Actions for 4 threads selected" });
    const shape = [...menu.children].map((node) => node.getAttribute("role") === "separator"
      ? "|" : [...node.querySelectorAll("[role^='menuitem']")].map((item) => item.querySelector("span")?.textContent ?? item.textContent));
    // The child goes with its parent's tray and counts toward the label; the
    // working thread stays out of both Settle and Archive.
    expect(shape).toContainEqual(["Settle 3 Threads", "Archive 3 Threads"]);
    expect(shape.filter((part) => part === "|")).toHaveLength(shape.length >> 1);
    expect(within(menu).getByRole("menuitem", { name: "Settle 3 Threads. Skips 1 thread working" })).toBeInTheDocument();
    await act(async () => { fireEvent.click(within(menu).getByRole("menuitem", { name: /^Settle 3 Threads/ })); });
    // Only the first request clears the last settle notice, so a refusal of
    // the parent stays shown while the rest settle.
    expect(onSetThreadSettled.mock.calls.map(([thread, settled, options]) => [thread.id, settled, options]))
      .toEqual([[parent.id, true, undefined], [root.id, true, { keepError: true }]]);

    // The owner checks sub-threads this window has not loaded. Refused, the
    // parent's tray stays out, so the child it held back settles on its own.
    onSetThreadSettled.mockClear();
    refused.add(parent.id);
    fireEvent.contextMenu(row("Root"));
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: /^Settle 3 Threads/ })); });
    expect(onSetThreadSettled.mock.calls.map(([thread]) => thread.id)).toEqual([parent.id, child.id, root.id]);
  });

  it("counts selected sub-threads in the bulk Unsettle label while unsettling only the settled parent", async () => {
    const parent: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-settled-parent",
      title: "Settled Parent",
      updatedAt: sharedThread.updatedAt,
      settledAt: 1_000,
      subthreadsCollapsed: false,
      inbox: { inInbox: false },
    };
    const child: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-settled-child",
      title: "Tray Child",
      updatedAt: sharedThread.updatedAt - 1,
      parentThreadId: parent.id,
      settledAt: parent.settledAt,
      inbox: { inInbox: false },
    };
    const threads = [parent, child];
    const project: NavigationDirectorySummary = { ...directories[0]!,
      threadKeys: threads.map((row) => `${row.source}:${row.id}`), settledCollapsed: false };
    const onSetThreadSettled = vi.fn(async (
      thread: NavigationThreadSummary,
      _settled: boolean,
    ) => ({
      backend: thread.source,
      threadId: thread.id,
    }));
    render(<Sidebar backends={backends} browseMode="directories"
      directories={[project]}
      inboxThreads={threads} threads={threads} loading={false}
      onArchiveThread={async () => undefined} onSetThreadSettled={onSetThreadSettled}
      onSetThreadParent={async () => undefined}
      onSelectThread={() => undefined} onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />);

    const row = (title: string) => screen.getByRole("button", { name: title });
    fireEvent.click(screen.getByRole("button", { name: "PwrAgent" }));
    fireEvent.click(row("Settled Parent"), { metaKey: true });
    fireEvent.click(row("Tray Child"), { metaKey: true });
    fireEvent.contextMenu(row("Tray Child"));
    const menu = screen.getByRole("menu", { name: "Actions for 2 threads selected" });
    expect(within(menu).getByRole("menuitem", { name: "Unsettle 2 Threads" })).toBeInTheDocument();
    await act(async () => { fireEvent.click(within(menu).getByRole("menuitem", { name: "Unsettle 2 Threads" })); });
    expect(onSetThreadSettled.mock.calls.map(([thread, settled]) => [thread.id, settled]))
      .toEqual([[parent.id, false]]);
  });

  it("limits each batch action to its compatible thread subset", async () => {
    const onSetThreadParent = vi.fn(async () => undefined);
    const onSetThreadPin = vi.fn(async () => undefined);
    const onReorderThreadPins = vi.fn(async () => undefined);
    const pinnedThread = {
      ...sharedThread,
      id: "thread-pinned",
      title: "Pinned batch thread",
      pinnedRank: "1024",
    };
    const parentThread = {
      ...sharedThread,
      id: "thread-parent",
      title: "Batch parent thread",
      subthreadsCollapsed: false,
    };
    const childThread = {
      ...sharedThread,
      id: "thread-child",
      title: "Child batch thread",
      parentThreadId: parentThread.id,
    };
    const unpinnedThread = {
      ...sharedThread,
      id: "thread-unpinned",
      title: "Unpinned batch thread",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[pinnedThread, parentThread, childThread, unpinnedThread]}
        loading={false}
        selectedItemKey={threadSummaryIdentityKey(childThread)}
        threads={[pinnedThread, parentThread, childThread, unpinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
        onSetThreadParent={onSetThreadParent}
        onSetThreadPin={onSetThreadPin}
      />,
    );

    const pinnedButton = screen.getByRole("button", {
      name: /^Pinned batch thread/,
    });
    const childButton = screen.getByRole("button", {
      name: "Child batch thread",
    });
    const unpinnedButton = screen.getByRole("button", {
      name: "Unpinned batch thread",
    });
    fireEvent.click(childButton);
    fireEvent.click(pinnedButton, { metaKey: true });
    fireEvent.click(unpinnedButton, { metaKey: true });

    fireEvent.contextMenu(pinnedButton, { clientX: 48, clientY: 64 });
    expect(
      screen.getByRole("menuitem", { name: "Unpin 1 Thread" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Pin 1 Thread" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Unlink 1 Thread from Parent" }),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Unlink 1 Thread from Parent" }),
      );
    });
    expect(onSetThreadParent).toHaveBeenCalledWith(childThread, undefined);

    fireEvent.contextMenu(pinnedButton, { clientX: 48, clientY: 64 });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Unpin 1 Thread" }));
    });
    expect(onSetThreadPin).toHaveBeenCalledWith(pinnedThread, false);
  });

  it("uses the expanded directory order for Shift ranges", () => {
    const secondThread = {
      ...sharedThread,
      id: "thread-directory-second",
      title: "Directory second thread",
    };
    const directory = {
      ...directories[0]!,
      threadKeys: ["codex:thread-1", "codex:thread-directory-second"],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directory]}
        inboxThreads={[sharedThread, secondThread]}
        loading={false}
        threads={[sharedThread, secondThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const directorySummary = screen
      .getAllByRole("button", { name: /PwrAgent/i })
      .find((button) => button.getAttribute("aria-expanded") === "false");
    expect(directorySummary).toBeDefined();
    fireEvent.click(directorySummary!);

    const firstButton = screen.getByRole("button", {
      name: "Cross-project cleanup",
    });
    const secondButton = screen.getByRole("button", {
      name: "Directory second thread",
    });
    fireEvent.click(firstButton);
    fireEvent.click(secondButton, { shiftKey: true });

    expect(firstButton).toHaveAttribute("aria-pressed", "true");
    expect(secondButton).toHaveAttribute("aria-pressed", "true");
  });

  it("Shift-selects visible threads across expanded projects", () => {
    const secondThread = { ...sharedThread, id: "across-project", title: "Across project" };
    const thirdThread = { ...sharedThread, id: "last-project", title: "Last project" };
    const projects = [sharedThread, secondThread, thirdThread].map((thread, index) => ({
      ...directories[0]!, key: `directory:/project-${index}`, label: `Project ${index}`,
      path: `/project-${index}`, threadKeys: [`codex:${thread.id}`],
    }));
    render(<Sidebar backends={backends} browseMode="directories" directories={projects}
      inboxThreads={[]} threads={[sharedThread, secondThread, thirdThread]} loading={false}
      onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined} />);
    for (let index = 0; index < 3; index++) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Project ${index}(,|$)`) }));
    }
    const first = screen.getByRole("button", { name: sharedThread.title });
    const middle = screen.getByRole("button", { name: secondThread.title });
    const last = screen.getByRole("button", { name: thirdThread.title });
    fireEvent.click(first);
    fireEvent.click(last, { shiftKey: true });
    for (const button of [first, middle, last]) expect(button).toHaveAttribute("aria-pressed", "true");
  });

  it.each([false, true])("keeps shared-thread ranges in the clicked project (shared anchor: %s)", async (sharedAnchor) => {
    const x = { ...sharedThread, id: "only-a", title: "Only A" };
    const y = { ...sharedThread, id: "only-b", title: "Only B" };
    const projects = [
      { ...directories[0]!, key: "directory:/a", label: "Project A", path: "/a",
        pinnedRank: "1024", threadKeys: ["codex:thread-1", "codex:only-a"] },
      { ...directories[0]!, key: "directory:/b", label: "Project B", path: "/b",
        pinnedRank: "2048", threadKeys: ["codex:only-b", "codex:thread-1"] },
    ];
    const onArchiveThread = vi.fn(async (_thread: NavigationThreadSummary) => undefined);
    const sidebar = (selectedItemKey?: string) => <Sidebar backends={backends}
      browseMode="directories" directories={projects} inboxThreads={[]} threads={[y, sharedThread, x]}
      selectedItemKey={selectedItemKey} loading={false} onArchiveThread={onArchiveThread}
      onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined} />;
    const { rerender } = render(sidebar());
    for (const label of ["Project A", "Project B"]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${label}(,|$)`) }));
    }
    const sharedRows = screen.getAllByRole("button", { name: sharedThread.title });
    const yRow = screen.getByRole("button", { name: y.title });
    const xRow = screen.getByRole("button", { name: x.title });
    fireEvent.click(sharedAnchor ? sharedRows[1]! : yRow);
    // The navigation update after a plain click must preserve the clicked occurrence.
    rerender(sidebar(sharedAnchor ? "codex:thread-1" : "codex:only-b"));
    fireEvent.click(sharedAnchor ? yRow : sharedRows[1]!, { shiftKey: true });
    expect(yRow).toHaveAttribute("aria-pressed", "true");
    expect(xRow).toHaveAttribute("aria-pressed", "false");
    for (const row of sharedRows) expect(row).toHaveAttribute("aria-pressed", "true");
    fireEvent.contextMenu(yRow);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Archive 2 Threads" }));
    });
    expect(onArchiveThread.mock.calls.map(([thread]) => (thread as NavigationThreadSummary).id))
      .toEqual([y.id, sharedThread.id]);

    // A range between two occurrences of the same thread includes the intervening rows,
    // but each thread is archived only once.
    onArchiveThread.mockClear();
    fireEvent.click(sharedRows[0]!);
    fireEvent.click(sharedRows[1]!, { shiftKey: true });
    expect(xRow).toHaveAttribute("aria-pressed", "true");
    expect(yRow).toHaveAttribute("aria-pressed", "true");
    fireEvent.contextMenu(yRow);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Archive 3 Threads" }));
    });
    expect(onArchiveThread.mock.calls.map(([thread]) => (thread as NavigationThreadSummary).id))
      .toEqual([y.id, sharedThread.id, x.id]);
  });

  it("archives selected projects through complete owner membership", async () => {
    const onArchiveDirectories = vi.fn(async () => undefined);
    const projects = [0, 1].map((index) => ({ ...directories[0]!,
      key: `directory:/project-${index}`, label: `Project ${index}`, path: `/project-${index}`, threadKeys: [],
    }));
    render(<Sidebar backends={backends} browseMode="directories" directories={projects}
      inboxThreads={[]} threads={[]} loading={false} onArchiveDirectories={onArchiveDirectories}
      onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined} />);
    const first = screen.getByRole("button", { name: "Project 0" });
    const last = screen.getByRole("button", { name: "Project 1" });
    fireEvent.click(first, { metaKey: true });
    fireEvent.click(last, { shiftKey: true });
    fireEvent.contextMenu(last);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Archive Threads and Remove Projects" }));
    });
    expect(onArchiveDirectories).toHaveBeenCalledWith(projects.map((project) => project.key));
  });

  it("sets Archive apart from Mark Read in a menu for several projects", () => {
    // Archive's separator waited for a path or forge section, which a menu
    // for several projects has neither of: it ran into Mark Read.
    const projects = [0, 1].map((index) => ({ ...directories[0]!,
      key: `directory:/project-${index}`, label: `Project ${index}`, path: `/project-${index}`, threadKeys: [],
    }));
    render(<Sidebar backends={backends} browseMode="directories" directories={projects}
      inboxThreads={[]} threads={[]} loading={false} onArchiveDirectories={async () => undefined}
      onMarkDirectoriesSeen={async () => undefined}
      onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined} />);
    const first = screen.getByRole("button", { name: "Project 0" });
    const last = screen.getByRole("button", { name: "Project 1" });
    fireEvent.click(first, { metaKey: true });
    fireEvent.click(last, { shiftKey: true });
    fireEvent.contextMenu(last);
    const shape = [...screen.getByRole("menu").children].map((node) => node.getAttribute("role") === "separator"
      ? "|" : [...node.querySelectorAll("[role^='menuitem']")].map((item) => item.textContent).join(", "));
    expect(shape).toEqual(["Mark Read", "|", "Archive Threads and Remove Projects"]);
  });

  it("offers Clean Up Project for one local project and opens maintenance scoped to its path", () => {
    const openThreadMaintenance = vi.fn();
    const projects = [0, 1].map((index) => ({ ...directories[0]!,
      key: `directory:/project-${index}`, label: `Project ${index}`, path: `/project-${index}`, threadKeys: [],
    }));
    const placeholder = { ...projects[1]!, key: "directory:/placeholder", label: "Placeholder", path: "/placeholder",
      localAvailability: "unconfigured" as const };
    const sidebar = (launcher?: typeof openThreadMaintenance) => (
      <ThreadMaintenanceLauncherContext.Provider value={launcher}>
        <Sidebar backends={backends} browseMode="directories" directories={[...projects, placeholder]}
          inboxThreads={[]} threads={[]} loading={false} onArchiveDirectories={async () => undefined}
          onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined} />
      </ThreadMaintenanceLauncherContext.Provider>
    );
    const { rerender } = render(sidebar(openThreadMaintenance));

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Placeholder, not configured on this instance/ }));
    expect(screen.queryByRole("menuitem", { name: "Clean Up Project…" })).toBeNull();
    pressEscape();

    const first = screen.getByRole("button", { name: "Project 0" });
    const last = screen.getByRole("button", { name: "Project 1" });
    fireEvent.click(first, { metaKey: true });
    fireEvent.click(last, { shiftKey: true });
    fireEvent.contextMenu(last);
    expect(screen.getByRole("menuitem", { name: "Archive Threads and Remove Projects" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Clean Up Project…" })).toBeNull();
    pressEscape();
    fireEvent.click(first);

    fireEvent.contextMenu(first);
    fireEvent.click(screen.getByRole("menuitem", { name: "Clean Up Project…" }));
    expect(openThreadMaintenance).toHaveBeenCalledWith({ projectKey: "/project-0" });
    expect(screen.queryByRole("menu")).toBeNull();

    rerender(sidebar(undefined));
    fireEvent.contextMenu(first);
    expect(screen.getByRole("menuitem", { name: "Archive Threads and Remove Project" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Clean Up Project…" })).toBeNull();
  });

  it("marks unread threads read across a Shift-selected range of collapsed directories", async () => {
    const onMarkThreadsSeen = vi.fn(async () => undefined);
    const onSetDirectoryPin = vi.fn(async () => undefined);
    const firstThread = {
      ...sharedThread,
      id: "thread-directory-first",
      title: "Directory first unread thread",
    };
    const sharedUnreadThread = {
      ...sharedThread,
      id: "thread-directory-shared",
      title: "Shared unread thread",
    };
    const lastThread = {
      ...sharedThread,
      id: "thread-directory-last",
      title: "Directory last unread thread",
    };
    const alreadyReadThread = {
      ...sharedThread,
      id: "thread-directory-read",
      title: "Already read thread",
      inbox: {
        inInbox: false,
      },
    };
    const firstDirectory: NavigationDirectorySummary = {
      key: "directory:/tmp/directory-first",
      kind: "directory",
      label: "Directory first",
      path: "/tmp/directory-first",
      threadKeys: [
        `codex:${firstThread.id}`,
        `codex:${sharedUnreadThread.id}`,
      ],
      needsAttentionCount: 2,
      latestUpdatedAt: firstThread.updatedAt,
    };
    const middleDirectory: NavigationDirectorySummary = {
      key: "directory:/tmp/directory-middle",
      kind: "directory",
      label: "Directory middle",
      path: "/tmp/directory-middle",
      threadKeys: [
        `codex:${sharedUnreadThread.id}`,
        `codex:${lastThread.id}`,
      ],
      needsAttentionCount: 2,
      latestUpdatedAt: sharedUnreadThread.updatedAt,
    };
    const lastDirectory: NavigationDirectorySummary = {
      key: "directory:/tmp/directory-last",
      kind: "directory",
      label: "Directory last",
      path: "/tmp/directory-last",
      threadKeys: [`codex:${alreadyReadThread.id}`],
      needsAttentionCount: 0,
      latestUpdatedAt: alreadyReadThread.updatedAt,
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[firstDirectory, middleDirectory, lastDirectory]}
        inboxThreads={[
          firstThread,
          sharedUnreadThread,
          lastThread,
          alreadyReadThread,
        ]}
        loading={false}
        threads={[
          firstThread,
          sharedUnreadThread,
          lastThread,
          alreadyReadThread,
        ]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onMarkThreadsSeen={onMarkThreadsSeen}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryPin={onSetDirectoryPin}
      />,
    );

    const getDirectorySummary = (name: string): HTMLElement => {
      const summary = screen
        .getAllByRole("button", { name })
        .find((button) => button.hasAttribute("aria-expanded"));
      if (!summary) {
        throw new Error(`Could not find ${name} directory summary`);
      }
      return summary;
    };
    const firstSummary = getDirectorySummary(
      "Directory first, 2, 2 threads to review",
    );
    const middleSummary = getDirectorySummary(
      "Directory middle, 2, 2 threads to review",
    );
    const lastSummary = getDirectorySummary("Directory last");

    // Modified clicks leave the collapsed directory list stable while building
    // a range. The shared thread appears in two selected directories but must
    // be passed to the bulk action only once.
    fireEvent.click(firstSummary, { metaKey: true });
    fireEvent.click(lastSummary, { shiftKey: true });

    expect(firstSummary).toHaveAttribute("aria-expanded", "false");
    expect(middleSummary).toHaveAttribute("aria-expanded", "false");
    expect(lastSummary).toHaveAttribute("aria-expanded", "false");
    expect(firstSummary).toHaveAttribute("aria-pressed", "true");
    expect(middleSummary).toHaveAttribute("aria-pressed", "true");
    expect(lastSummary).toHaveAttribute("aria-pressed", "true");

    fireEvent.contextMenu(middleSummary, { clientX: 48, clientY: 64 });
    const menu = screen.getByRole("menu", {
      name: "Actions for 3 directories selected",
    });
    expect(
      within(menu).queryByRole("menuitem", { name: "Pin Directory" }),
    ).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark Read" }));
    });

    expect(onMarkThreadsSeen).toHaveBeenCalledWith([
      firstThread,
      sharedUnreadThread,
      lastThread,
    ]);
    expect(onSetDirectoryPin).not.toHaveBeenCalled();
  });

  it("separates pinning, creation, management, and copy thread actions", () => {
    const forkBackends = backends.map((backend) =>
      backend.kind === "codex"
        ? {
            ...backend,
            capabilities: {
              ...backend.capabilities,
              forkThread: true,
            },
          }
        : backend,
    );
    const pinnedThread = {
      ...sharedThread,
      pinnedRank: "1024",
    };

    render(
      <Sidebar
        backends={forkBackends}
        // Move Up / Move Down only surface where a pinned section is
        // rendered, which is the Directories lens.
        browseMode="directories"
        directories={directories}
        inboxThreads={[pinnedThread]}
        loading={false}
        selectedItemKey="codex:thread-1"
        threads={[pinnedThread]}
        onArchiveThread={async () => undefined}
        onBrowseModeChange={() => undefined}
        onCreateSubthread={async () => undefined}
        onCreateThread={async () => undefined}
        onForkThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadPin={async () => undefined}
      />,
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: /^Cross-project cleanup/ }),
      { clientX: 48, clientY: 64 },
    );

    const menu = screen.getByRole("menu");
    const sections = [...menu.children].filter((child) =>
      child.classList.contains("thread-context-menu__section"),
    );
    expect(sections).toHaveLength(5);
    expect(sections[0]).toHaveTextContent("Pinned");
    // Archive puts a finished thread away, as Settle does, so it leads the
    // actions below the pin items instead of closing the management ones.
    expect(sections[1]).toHaveTextContent("Archive Thread");
    expect(sections[2]).toHaveTextContent("Sub-thread in Same Worktree");
    expect(sections[2]).toHaveTextContent("Fork into New Worktree");
    expect(sections[3]).toHaveTextContent("Move Up");
    expect(sections[3]).not.toHaveTextContent("Archive Thread");
    expect(sections[4]).toHaveTextContent("Copy Thread Link");
    expect(
      menu.querySelectorAll(".thread-context-menu__separator"),
    ).toHaveLength(4);
  });

  it("holds Archive back from a busy thread in its menu, its shortcut and a selection, as Settle does", async () => {
    // Oracle: a thread is busy while a turn runs, a sub-agent or background
    // task works, or a send waits in its queue. Each flag alone, then all.
    const queued = [{ queueEntryId: "q1", origin: "manual" as const, displayText: "hi", createdAt: 1, position: 0 }];
    const work: Array<[string, Partial<NavigationThreadSummary>]> = [
      ["Idle", {}],
      ["Turn", { threadStatus: "active" }],
      ["SubAgent", { hasActiveSubAgent: true }],
      ["Background", { hasBackgroundTasks: true }],
      ["Queued", { queuedTurns: queued }],
      ["Everything", { threadStatus: "active", hasActiveSubAgent: true, hasBackgroundTasks: true, queuedTurns: queued }],
    ];
    const busy = (state: Partial<NavigationThreadSummary>): boolean =>
      state.threadStatus === "active"
      || state.hasActiveSubAgent === true
      || state.hasBackgroundTasks === true
      || (state.queuedTurns?.length ?? 0) > 0;
    // Each root stands alone; each parent is idle and holds one child in that state.
    const roots: NavigationThreadSummary[] = work.map(([name, state], index) => ({
      ...sharedThread, id: `root-${index}`, title: `Root ${name}`, updatedAt: sharedThread.updatedAt - index, ...state,
    }));
    const parents: NavigationThreadSummary[] = work.map(([name], index) => ({
      ...sharedThread, id: `parent-${index}`, title: `Parent ${name}`, updatedAt: sharedThread.updatedAt - 100 - 2 * index,
    }));
    const children: NavigationThreadSummary[] = work.map(([name, state], index) => ({
      ...sharedThread, id: `child-${index}`, title: `Child ${name}`, parentThreadId: `parent-${index}`,
      updatedAt: sharedThread.updatedAt - 101 - 2 * index, ...state,
    }));
    const onArchiveThread = vi.fn(async (_thread: NavigationThreadSummary, _options?: unknown) => undefined);
    // The list pages after 14 rows, so the roots and the groups render apart.
    const renderThreads = (threads: NavigationThreadSummary[]) => render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={threads}
        loading={false}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={onArchiveThread}
      />,
    );
    const row = (title: string) => screen.getByRole("button", { name: title });
    const menuItem = (label: string) => within(screen.getByRole("menu")).getAllByRole("menuitem")
      .find((item) => item.querySelector("span")?.textContent === label)!;
    const archivedIds = () => onArchiveThread.mock.calls.map(([thread]) => thread.id);
    const chooseFromMenu = async (title: string, label: string, expectBusy: boolean) => {
      onArchiveThread.mockClear();
      fireEvent.contextMenu(row(title));
      const item = menuItem(label);
      expect({ title, label, disabled: item.getAttribute("aria-disabled") === "true" })
        .toEqual({ title, label, disabled: expectBusy });
      await act(async () => { fireEvent.click(item); });
      if (screen.queryByRole("menu")) fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    };

    const rootsView = renderThreads(roots);
    for (const [index, [, state]] of work.entries()) {
      await chooseFromMenu(roots[index]!.title, "Archive Thread", busy(state));
      expect(archivedIds()).toEqual(busy(state) ? [] : [roots[index]!.id]);
    }
    for (const index of work.keys()) {
      onArchiveThread.mockClear();
      const target = row(roots[index]!.title);
      target.focus();
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent("keydown", {
          bubbles: true, cancelable: true, key: "Backspace", code: "Backspace", ctrlKey: true, shiftKey: true,
        }));
      });
      // A busy thread alone still goes to the archive, whose refusal tells
      // the operator why nothing happened; the shortcut is never silent.
      expect({ title: roots[index]!.title, archived: archivedIds() })
        .toEqual({ title: roots[index]!.title, archived: [roots[index]!.id] });
    }

    onArchiveThread.mockClear();
    for (const root of roots) fireEvent.click(row(root.title), { metaKey: true });
    fireEvent.contextMenu(row(roots[0]!.title));
    const idleRoots = roots.filter((_root, index) => !busy(work[index]![1]));
    const bulkLabel = `Archive ${idleRoots.length} Thread${idleRoots.length === 1 ? "" : "s"}`;
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: bulkLabel }));
    });
    expect(archivedIds().sort()).toEqual(idleRoots.map((root) => root.id).sort());
    rootsView.unmount();

    renderThreads([...parents, ...children]);
    for (const [index, [, state]] of work.entries()) {
      // Archiving only the parent leaves the child working where it is.
      await chooseFromMenu(parents[index]!.title, "Archive Thread Only", false);
      expect(archivedIds()).toEqual([parents[index]!.id]);
      await chooseFromMenu(parents[index]!.title, "Archive Thread + Sub-Threads", busy(state));
      expect(archivedIds()).toEqual(busy(state) ? [] : [parents[index]!.id]);
    }
  });

  it("splits parent archive actions between ungrouping children and archiving the group", async () => {
    const onArchiveThread = vi.fn(async () => undefined);
    const childThread = {
      ...sharedThread,
      id: "thread-child",
      title: "Child thread",
      parentThreadId: sharedThread.id,
      updatedAt: sharedThread.updatedAt + 1,
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread, childThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread, childThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={onArchiveThread}
      />
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: "Open thread actions" })[0]!
    );

    expect(
      screen.getByRole("menuitem", {
        name: "Archive Thread Only. Ungroup 1 sub-thread",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", {
        name: "Archive Thread and Sub-Threads. Archive 2 threads",
      }),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", {
          name: "Archive Thread Only. Ungroup 1 sub-thread",
        }),
      );
    });

    // The open thread goes, so the row after it opens: here the child,
    // which the archive ungroups rather than removes.
    expect(onArchiveThread).toHaveBeenCalledWith(sharedThread, {
      includeSubthreads: false,
      nextSelectionKey: "codex:thread-child",
    });
  });

  it("archives the whole group from the parent row menu", async () => {
    const onArchiveThread = vi.fn(async () => undefined);
    const childThread = {
      ...sharedThread,
      id: "thread-child",
      title: "Child thread",
      parentThreadId: sharedThread.id,
      updatedAt: sharedThread.updatedAt + 1,
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread, childThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread, childThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={onArchiveThread}
      />
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: "Open thread actions" })[0]!
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", {
          name: "Archive Thread and Sub-Threads. Archive 2 threads",
        }),
      );
    });

    expect(onArchiveThread).toHaveBeenCalledWith(sharedThread, {
      includeSubthreads: true,
    });
  });

  it("offers both parent archives on a collapsed parent whose sub-threads are not loaded", async () => {
    const onArchiveThread = vi.fn(async () => undefined);
    // Collapsed: the owner reports six sub-threads, none of them in the list.
    const collapsedParent = {
      ...sharedThread,
      ordinaryChildCount: 6,
      subthreadsCollapsed: true,
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[collapsedParent]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[collapsedParent]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={onArchiveThread}
      />
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: "Open thread actions" })[0]!
    );

    expect(
      screen.queryByRole("menuitem", { name: "Archive Thread" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", {
        name: "Archive Thread Only. Ungroup 6 sub-threads",
      }),
    ).toBeInTheDocument();
    // Unloaded sub-threads may have sub-threads of their own.
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", {
          name: "Archive Thread and Sub-Threads. Archive at least 7 threads",
        }),
      );
    });

    expect(onArchiveThread).toHaveBeenCalledWith(collapsedParent, {
      includeSubthreads: true,
    });
  });

  it("pins from the row menu and leaves pinned threads in sort order in Inbox when pins stay in place", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const pinnedThread = {
      ...updatedSinceSeenThread,
      pinnedRank: "1024",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        pinnedThreadsOnTop={false}
        selectedItemKey={undefined}
        threads={[sharedThread, pinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadPin={onSetThreadPin}
      />
    );

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    const rows = within(browseSection as HTMLElement).getAllByRole("button", {
      name: /Cross-project cleanup|Updated thread/i,
    });
    // With pinned threads kept in place, Inbox is a pure sort order: the
    // pinned thread keeps the position the owner's ordering gave it.
    expect(rows.map((row) => threadCard(row).textContent)).toEqual([
      expect.stringContaining("Cross-project cleanup"),
      expect.stringContaining("Updated thread"),
    ]);
    expect(screen.queryByRole("button", { name: /^Pinned \d/ })).not.toBeInTheDocument();
    expect(
      within(
        rows[1]!.closest(".thread-row-shell") as HTMLElement,
      ).getByRole("button", { name: "Unpin thread" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("separator", { name: "Unpinned threads" }),
    ).not.toBeInTheDocument();

    const unpinnedRow = within(browseSection as HTMLElement).getByRole("button", {
      name: /Cross-project cleanup/i,
    });
    const overflowButton = unpinnedRow
      .closest(".thread-row-shell")
      ?.querySelector(".thread-row__overflow-button") as HTMLButtonElement;
    fireEvent.click(overflowButton);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Pinned" }));

    expect(onSetThreadPin).toHaveBeenCalledWith(sharedThread, true);
  });

  it("exposes Move Up / Move Down with shortcut hints on a pinned thread's context menu", async () => {
    stubMacPlatform();
    // Discoverability: the Cmd+Arrow keyboard shortcut for
    // reordering pinned threads is invisible without a surfaced
    // affordance. Mirrors the macOS-native pattern of showing
    // the shortcut hint inline on the menu item.
    const onReorderThreadPins = vi.fn(async () => undefined);
    const pinnedTop = {
      ...sharedThread,
      id: "thread-top",
      title: "Top pinned thread",
      pinnedRank: "1024",
    };
    const pinnedBottom = {
      ...sharedThread,
      id: "thread-bottom",
      title: "Bottom pinned thread",
      pinnedRank: "2048",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0]!,
            ...{ threadKeys: ["codex:thread-top", "codex:thread-bottom"] },
          },
        ]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-top"
        threads={[pinnedTop, pinnedBottom]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
        onSetThreadPin={async () => undefined}
      />,
    );

    // Open context menu on the TOP pinned thread → Move Up
    // disabled, Move Down enabled, both shortcut hints visible.
    const topRow = screen
      .getByRole("button", { name: /Top pinned thread/i })
      .closest(".thread-row-shell") as HTMLElement;
    fireEvent.click(
      topRow.querySelector(".thread-row__overflow-button") as HTMLButtonElement,
    );

    const moveUp = await screen.findByRole("menuitem", { name: /Move Up/i });
    const moveDown = await screen.findByRole("menuitem", {
      name: /Move Down/i,
    });
    expect(moveUp).toBeDisabled();
    expect(moveDown).not.toBeDisabled();
    // Unified shortcut with directory pinning, in the native menu's
    // modifier order (⌃⌥⇧⌘).
    expect(moveUp).toHaveTextContent("⇧⌘↑");
    expect(moveDown).toHaveTextContent("⇧⌘↓");
    // aria-keyshortcuts so screen readers can announce the binding
    // independently of the visual chip (which is aria-hidden).
    expect(moveUp).toHaveAttribute("aria-keyshortcuts", "Meta+Shift+ArrowUp");
    expect(moveDown).toHaveAttribute(
      "aria-keyshortcuts",
      "Meta+Shift+ArrowDown",
    );

    // Click Move Down on the top thread → swap order.
    await clickElement(moveDown);
    expect(onReorderThreadPins).toHaveBeenCalledWith([
      `codex:${pinnedBottom.id}`,
      `codex:${pinnedTop.id}`,
    ], { key: `codex:${pinnedTop.id}`, direction: "down" });
  });

  it("toggles Keep Checkout Awake in place for a PwrAgent worktree, and only there", async () => {
    const onSetThreadCheckoutHibernation = vi.fn(async () => undefined);
    const owned = {
      ...sharedThread,
      id: "thread-owned",
      title: "Rebuild checkout flow",
      keepCheckoutAwake: true,
      linkedDirectories: [{
        ...sharedThread.linkedDirectories[0]!,
        worktreePath: "/Users/fixture-user/.pwragent/worktrees/k3m9q2/PwrAgent",
      }],
    };
    const codexOwned = { ...sharedThread, id: "thread-codex", title: "Codex worktree" };
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[owned, codexOwned]}
        loading={false}
        creatingThread={undefined}
        threads={[owned, codexOwned]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadCheckoutHibernation={onSetThreadCheckoutHibernation}
      />,
    );
    const row = (title: RegExp) => screen.getByRole("button", { name: title }).closest(".thread-row-shell") as HTMLElement;
    fireEvent.click(row(/Rebuild checkout flow/).querySelector(".thread-row__overflow-button") as HTMLButtonElement);
    const awake = await screen.findByRole("menuitemcheckbox", { name: "Keep Checkout Awake" });
    expect(awake).toHaveAttribute("aria-checked", "true");
    await clickElement(awake);
    expect(onSetThreadCheckoutHibernation).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "thread-owned" }), { keepAwake: false },
    );
    // A checkable item: the menu stays open after the toggle.
    expect(screen.getByRole("menu")).toBeInTheDocument();
    pressEscape();

    // Codex's own worktrees never hibernate, so they offer no such item.
    fireEvent.click(row(/Codex worktree/).querySelector(".thread-row__overflow-button") as HTMLButtonElement);
    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitemcheckbox", { name: "Keep Checkout Awake" })).toBeNull();
  });

  it("keeps a pin at top from the context menu and moves only within its tier", async () => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    const kept = {
      ...sharedThread,
      id: "thread-kept",
      title: "Release manager",
      pinnedRank: String(-(2 ** 40)),
    };
    const ordinary = {
      ...sharedThread,
      id: "thread-ordinary",
      title: "Fresh pin",
      pinnedRank: "1024",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0]!,
            ...{ threadKeys: ["codex:thread-kept", "codex:thread-ordinary"] },
          },
        ]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-kept"
        threads={[kept, ordinary]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
        onSetThreadPin={async () => undefined}
      />,
    );

    const keptRow = screen
      .getByRole("button", { name: /Release manager/i })
      .closest(".thread-row-shell") as HTMLElement;
    const ordinaryRow = screen
      .getByRole("button", { name: /Fresh pin/i })
      .closest(".thread-row-shell") as HTMLElement;
    expect(keptRow.querySelector(".thread-row__pin--kept")).not.toBeNull();
    expect(ordinaryRow.querySelector(".thread-row__pin--kept")).toBeNull();

    // The kept row is last in its own tier, so Move Down cannot push it
    // below the seam even though an ordinary pin follows it.
    fireEvent.click(
      keptRow.querySelector(".thread-row__overflow-button") as HTMLButtonElement,
    );
    expect(
      await screen.findByRole("menuitem", { name: /Move Down/i }),
    ).toBeDisabled();
    const keepChecked = await screen.findByRole("menuitemcheckbox", { name: "Keep at Top" });
    expect(keepChecked).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemcheckbox", { name: "Pinned" }))
      .toHaveAttribute("aria-checked", "true");
    await clickElement(keepChecked);
    expect(onReorderThreadPins).toHaveBeenLastCalledWith([], {
      key: "codex:thread-kept",
      keepAtTop: false,
    });
    // The label never changes and the menu stays open after a toggle.
    expect(screen.getByRole("menu")).toBeInTheDocument();
    pressEscape();

    fireEvent.click(
      ordinaryRow.querySelector(".thread-row__overflow-button") as HTMLButtonElement,
    );
    const keepUnchecked = await screen.findByRole("menuitemcheckbox", { name: "Keep at Top" });
    expect(keepUnchecked).toHaveAttribute("aria-checked", "false");
    await clickElement(keepUnchecked);
    expect(onReorderThreadPins).toHaveBeenLastCalledWith([], {
      key: "codex:thread-ordinary",
      keepAtTop: true,
    });
  });

  it("omits Move Up / Move Down from an unpinned thread's context menu", async () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadPin={async () => undefined}
      />,
    );

    const row = screen
      .getByRole("button", { name: /Cross-project cleanup/i })
      .closest(".thread-row-shell") as HTMLElement;
    fireEvent.click(
      row.querySelector(".thread-row__overflow-button") as HTMLButtonElement,
    );

    await screen.findByRole("menuitemcheckbox", { name: "Pinned" });
    expect(
      screen.queryByRole("menuitem", { name: /Move Up/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /Move Down/i }),
    ).not.toBeInTheDocument();
  });

  it("renders pinned threads above directory threads inside each expanded directory", () => {
    const pinnedThread = {
      ...updatedSinceSeenThread,
      pinnedRank: "1024",
    };
    const directoryWithPinnedThread = {
      ...directories[0],
      threadKeys: ["codex:thread-1", "codex:thread-updated"],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directoryWithPinnedThread]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[sharedThread, pinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const directoryThreads = screen
      .getByRole("button", {
        name: "Hide unpinned threads for PwrAgent",
      })
      .closest(".directory-row__threads") as HTMLElement;
    expect(
      screen.queryByRole("separator", {
        name: "Pinned threads for PwrAgent",
      }),
    ).not.toBeInTheDocument();

    const rows = within(directoryThreads).getAllByRole("button", {
      name: /Cross-project cleanup|Updated thread/i,
    });
    expect(threadCard(rows[0]!)).toHaveTextContent("Updated thread");
    // Pinned state rides the title line as `.thread-row__pin` since the
    // 2026-08 density pass (the old role="img" pin chip left the chip
    // flow). This render omits `onSetThreadPin`, so it gets the
    // handler-less aria-hidden static variant; with a handler wired (as
    // the live app always does) the same slot is a real "Unpin thread"
    // button — see the transcript-gaps pin tests in
    // thread-row-chips.test.tsx for that form.
    expect(
      threadCard(rows[0]!).querySelector(".thread-row__pin"),
    ).not.toBeNull();
    expect(threadCard(rows[1]!)).toHaveTextContent("Cross-project cleanup");
    expect(
      threadCard(rows[1]!).querySelector(".thread-row__pin"),
    ).toBeNull();
  });

  it("minimizes only unpinned directory threads and restores the sticky state", async () => {
    const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
    const pinnedThread = {
      ...updatedSinceSeenThread,
      pinnedRank: "1024",
    };
    const directoryWithPinnedThread = {
      ...directories[0],
      threadKeys: ["codex:thread-1", "codex:thread-updated"],
    };
    const renderSidebar = (directoryThreadsCollapsed: boolean) => (
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directoryWithPinnedThread,
            directoryThreadsCollapsed,
          },
        ]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[sharedThread, pinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
      />
    );

    const { rerender } = render(renderSidebar(false));

    const hideDirectoryThreads = screen.getByRole("button", {
      name: "Hide unpinned threads for PwrAgent",
    });
    const expandedDividerLabel = hideDirectoryThreads.querySelector(
      ".directory-row__thread-divider-label",
    );
    expect(expandedDividerLabel?.firstElementChild).toHaveClass(
      "directory-row__thread-divider-chevron",
      "is-open",
    );
    expect(expandedDividerLabel?.children[1]).toHaveTextContent(
      "Unpinned",
    );

    await clickElement(hideDirectoryThreads);
    expect(onSetDirectoryThreadsCollapsed).toHaveBeenCalledWith(
      expect.objectContaining({ key: directories[0].key }),
      true,
    );

    rerender(renderSidebar(true));

    expect(screen.getByText("Updated thread")).toBeInTheDocument();
    expect(screen.queryByText("Cross-project cleanup")).not.toBeInTheDocument();
    const showDirectoryThreads = screen.getByRole("button", {
      name: "Show unpinned threads for PwrAgent",
    });
    expect(showDirectoryThreads).toHaveAttribute("aria-expanded", "false");
    expect(
      showDirectoryThreads.querySelector(".directory-row__thread-divider-count"),
    ).toHaveAttribute("data-count", "1");
    const collapsedDividerLabel = showDirectoryThreads.querySelector(
      ".directory-row__thread-divider-label",
    );
    expect(collapsedDividerLabel?.firstElementChild).toHaveClass(
      "directory-row__thread-divider-chevron",
    );
    expect(collapsedDividerLabel?.firstElementChild).not.toHaveClass("is-open");
    expect(collapsedDividerLabel?.children[1]).toHaveTextContent(
      "Unpinned",
    );
  });

  it("collapses directory threads from the stuck divider in place", async () => {
    // The divider sticks under its project header while the unpinned rows
    // scroll past. Collapsing them from there removes every row below, and
    // the list landed on later projects with this one scrolled away. The
    // divider stays where it was clicked, right under the header.
    const pinnedThread = { ...updatedSinceSeenThread, pinnedRank: "1024" };
    const directoryWithPinnedThread = {
      ...directories[0],
      threadKeys: ["codex:thread-1", "codex:thread-updated"],
    };
    const renderSidebar = (directoryThreadsCollapsed: boolean) => (
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[{ ...directoryWithPinnedThread, directoryThreadsCollapsed }]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[sharedThread, pinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={async () => undefined}
      />
    );
    const { container, rerender } = render(renderSidebar(false));
    const list = container.querySelector<HTMLElement>(".directory-list")!;
    let scrollTop = 900;
    Object.defineProperty(list, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    const divider = screen.getByRole("button", {
      name: "Hide unpinned threads for PwrAgent",
    });
    const rectAt = (top: number) => ({
      x: 0, y: top, top, bottom: top + 24, left: 0, right: 300, width: 300, height: 24,
      toJSON: () => ({}),
    }) as DOMRect;
    // Stuck under the header when clicked; back in its place after the
    // collapse, 400px further up, since the rows below it are gone. Where it
    // rests follows the scroll, as layout does.
    vi.spyOn(divider, "getBoundingClientRect")
      .mockReturnValueOnce(rectAt(26))
      .mockImplementation(() => rectAt(-374 + 900 - scrollTop));

    await clickElement(divider);
    // The owner has not applied the collapse yet: nothing moves.
    expect(scrollTop).toBe(900);

    rerender(renderSidebar(true));

    expect(screen.getByRole("button", {
      name: "Show unpinned threads for PwrAgent",
    })).toBe(divider);
    expect(scrollTop).toBe(500);
    // One correction per click: later renders leave the list alone.
    rerender(renderSidebar(true));
    expect(scrollTop).toBe(500);
  });

  it.each([
    { name: "stuck to the bottom below pins", stuck: true, pinned: true },
    { name: "in its place below pins", stuck: false, pinned: true },
    { name: "stuck to the bottom without pins", stuck: true, pinned: false },
    { name: "in its place without pins", stuck: false, pinned: false },
  ])("opens Unpinned from the divider $name", async ({ stuck, pinned }) => {
    // A project with hundreds of pins keeps its Unpinned divider stuck to
    // the bottom of the list while the pins run past. Opening it there
    // added every row out of sight below the divider, so the project
    // scrolls to the start of the section once the owner renders it open.
    // Opened in its place, the rows appear right under it: nothing moves.
    const selectedThread = { ...updatedSinceSeenThread, ...(pinned ? { pinnedRank: "1024" } : {}) };
    const directory = {
      ...directories[0],
      threadKeys: ["codex:thread-1", "codex:thread-updated"],
    };
    const renderSidebar = (directoryThreadsCollapsed: boolean) => (
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[{ ...directory, directoryThreadsCollapsed }]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[sharedThread, selectedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={async () => undefined}
      />
    );
    const { container, rerender } = render(renderSidebar(true));
    const list = container.querySelector<HTMLElement>(".directory-list")!;
    const section = container.querySelector<HTMLElement>(".directory-row")!;
    const header = section.querySelector<HTMLElement>(".directory-row__header")!;
    const scrollTo = vi.fn();
    list.scrollTo = scrollTo as typeof list.scrollTo;
    Object.defineProperty(list, "scrollTop", { configurable: true, value: 900 });
    const rectAt = (top: number, height: number) => ({
      x: 0, y: top, top, bottom: top + height, left: 0, right: 300, width: 300, height,
      toJSON: () => ({}),
    }) as DOMRect;
    // The lane runs from y=80 to 480 with the project's header stuck at its
    // top. The divider's place in the flow is 2400px down, below its pins;
    // stuck, it is drawn at the lane's bottom, 456.
    const restingTop = stuck ? 2400 : 300;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(rectAt(80, 400));
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(rectAt(80, 24));
    const divider = screen.getByRole("button", { name: "Show unpinned threads for PwrAgent" });
    const origin = divider.previousElementSibling!;
    vi.spyOn(origin, "getBoundingClientRect").mockReturnValue(rectAt(restingTop, 0));
    vi.spyOn(divider, "getBoundingClientRect").mockImplementation(() =>
      divider.style.position === "static" || !stuck ? rectAt(restingTop, 24) : rectAt(456, 24));

    act(() => divider.focus());
    expect(divider).toHaveFocus();
    await clickElement(divider);
    // The owner has not opened it yet: nothing moves.
    expect(scrollTo).not.toHaveBeenCalled();

    rerender(renderSidebar(false));
    expect(screen.getByRole("button", { name: "Hide unpinned threads for PwrAgent" })).toBe(divider);
    expect(divider).toHaveFocus();
    if (stuck) {
      // The divider rests right under the header: 900 + 2400 - (80 + 24).
      expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 3196, behavior: "smooth" });
      expect(divider.style.position).toBe("");
    } else {
      expect(scrollTo).not.toHaveBeenCalled();
    }
    // One scroll per click: later renders leave the list alone.
    rerender(renderSidebar(false));
    expect(scrollTo).toHaveBeenCalledTimes(stuck ? 1 : 0);
  });

  it("keeps the Unpinned count open or closed, and scrolls to the start of the threads from the bar", async () => {
    // The count showed only while closed, so the label and the rules beside
    // it changed width on every toggle. And from deep in a long list the bar
    // beside the label is the way back to the start of the Unpinned
    // section (not the project's top, above its pins); the label (and
    // the keyboard) still toggles.
    const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
    const pinnedThread = { ...updatedSinceSeenThread, pinnedRank: "1024" };
    const directoryWithPinnedThread = {
      ...directories[0],
      threadKeys: ["codex:thread-1", "codex:thread-updated"],
    };
    const renderSidebar = (directoryThreadsCollapsed: boolean) => (
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[{ ...directoryWithPinnedThread, directoryThreadsCollapsed }]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[sharedThread, pinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
      />
    );
    const { container, rerender } = render(renderSidebar(false));
    const countOf = (name: string) => screen.getByRole("button", { name })
      .querySelector(".directory-row__thread-divider-count")?.getAttribute("data-count");
    expect(countOf("Hide unpinned threads for PwrAgent")).toBe("1");
    rerender(renderSidebar(true));
    expect(countOf("Show unpinned threads for PwrAgent")).toBe("1");
    rerender(renderSidebar(false));

    const list = container.querySelector<HTMLElement>(".directory-list")!;
    const section = container.querySelector<HTMLElement>(".directory-row")!;
    const header = section.querySelector<HTMLElement>(".directory-row__header")!;
    const scrollTo = vi.fn();
    list.scrollTo = scrollTo as typeof list.scrollTo;
    Object.defineProperty(list, "scrollTop", { configurable: true, value: 900 });
    const rectAt = (top: number, height: number) => ({
      x: 0, y: top, top, bottom: top + height, left: 0, right: 300, width: 300, height,
      toJSON: () => ({}),
    }) as DOMRect;
    // The lane at y=80; the project's top far above it, its header stuck
    // (24px) and the divider stuck under it at 104. In the flow, where it
    // rests, the divider is 500px above the lane.
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(rectAt(80, 400));
    vi.spyOn(section, "getBoundingClientRect").mockReturnValue(rectAt(-620, 2000));
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(rectAt(80, 24));
    const divider = screen.getByRole("button", { name: "Hide unpinned threads for PwrAgent" });
    vi.spyOn(divider, "getBoundingClientRect").mockImplementation(() =>
      divider.style.position === "static" ? rectAt(-500, 24) : rectAt(104, 24));

    const label = divider.querySelector<HTMLElement>(".directory-row__thread-divider-label")!;
    const press = async (target: HTMLElement, detail = 1) => {
      await act(async () => {
        fireEvent.pointerDown(target, { button: 0 });
        fireEvent.click(target, { detail });
      });
    };

    // A pointer click on the bar itself, beside the label, rests the
    // divider right under the header: 900 + -500 - (80 + 24). It stays
    // sticky afterwards.
    await press(divider);
    expect(scrollTo).toHaveBeenCalledWith({ top: 296, behavior: "smooth" });
    expect(divider.style.position).toBe("");
    expect(onSetDirectoryThreadsCollapsed).not.toHaveBeenCalled();

    // A pointer click on the label toggles.
    await press(label);
    expect(onSetDirectoryThreadsCollapsed).toHaveBeenCalledTimes(1);
    expect(onSetDirectoryThreadsCollapsed).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: directories[0].key }),
      true,
    );

    // A click with no pointer press (assistive technology, a script) on the
    // button itself toggles, whatever its `detail`.
    await act(async () => {
      fireEvent.click(divider, { detail: 1 });
    });
    expect(onSetDirectoryThreadsCollapsed).toHaveBeenCalledTimes(2);

    // So does the keyboard after a press that never became a click.
    await act(async () => {
      fireEvent.pointerDown(divider, { button: 0 });
    });
    await act(async () => {
      fireEvent.click(divider, { detail: 0 });
    });
    expect(onSetDirectoryThreadsCollapsed).toHaveBeenCalledTimes(3);
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it("publishes each project header's height for the sticky divider's offset", () => {
    // The divider sticks at `--directory-row-header-height`. Without it, it
    // sits at the 24px fallback and overlaps or gaps a taller header at the
    // larger title sizes.
    const observed: Element[] = [];
    let notify: ResizeObserverCallback | undefined;
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        notify = callback;
      }
      observe(element: Element) {
        observed.push(element);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { container } = render(
        <Sidebar
          backends={backends}
          browseMode="directories"
          directories={directories}
          inboxThreads={[sharedThread]}
          loading={false}
          creatingThread={undefined}
          threads={[sharedThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />,
      );
      const header = container.querySelector(".directory-row__header")!;
      expect(observed).toContain(header);
      act(() => {
        notify?.(
          [{ target: header, borderBoxSize: [{ blockSize: 31, inlineSize: 300 }] } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(
        container.querySelector<HTMLElement>(".directory-row")!.style.getPropertyValue("--directory-row-header-height"),
      ).toBe("31px");
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it("puts a flat lens's load more right under its last row, inside the scrolling lane", () => {
    // It rendered as a sibling after the lane, and the lane is `flex: 1`, so
    // the control landed at the rail's bottom edge — below the start actions,
    // whose hairline already reads as the end of the list. Operators could
    // not find it. It belongs to the list: after the last row, before the
    // start actions, scrolling with both.
    const pagedThreads = Array.from({ length: 12 }, (_, index) => ({
      ...sharedThread,
      id: `thread-page-${index + 1}`,
      title: `Paged thread ${index + 1}`,
      updatedAt: sharedThread.updatedAt - index,
    }));
    const pagedDirectory = {
      ...directories[0],
      threadKeys: pagedThreads.map(threadSummaryIdentityKey),
    };
    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={[pagedDirectory]}
        inboxThreads={pagedThreads}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={pagedThreads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateThreadWithoutDirectory={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const loadMore = screen.getByRole("button", { name: "Load more threads" });
    const lane = loadMore.closest(".sidebar-list--dense");
    expect(lane).not.toBeNull();
    const rows = lane!.querySelector('[role="list"]');
    expect(rows).not.toBeNull();
    expect(rows!.nextElementSibling).toBe(loadMore);
    const startChat = screen.getByRole("button", { name: "New scratch thread" });
    expect(lane!.contains(startChat)).toBe(true);
    expect(
      loadMore.compareDocumentPosition(startChat) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps the directory index pager inside the scrolling lane, before the start actions", () => {
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" } };
    const page = { ...navigationQueryFixture(request, { directories, threads: [sharedThread] }), nextCursor: "next" };
    render(<Sidebar backends={backends} browseMode="directories" directories={directories}
      threads={[sharedThread]} inboxThreads={[]} loading={false} creatingThread={undefined}
      selectedItemKey={undefined} onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined} onCreateThreadWithoutDirectory={async () => undefined}
      onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined}
      pagedNavigation={{ presentationReady: true, resources: new Map([["directory-index", { id: "directory-index", loading: false,
        state: { ...createNavigationPageState(request), page } }]]), directories: [], selectedDirectoryKeys: undefined, connected: true,
        invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
        rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined }} />);
    const loadMore = screen.getByRole("button", { name: "Load more directories" });
    expect(loadMore.closest(".sidebar-list--dense")).not.toBeNull();
    const startChat = screen.getByRole("button", { name: "New scratch thread" });
    expect(
      loadMore.compareDocumentPosition(startChat) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("still offers the lens pager while the list shows a status line", () => {
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } };
    const page = { ...navigationQueryFixture(request, { directories, threads: [] }), nextCursor: "next" };
    render(<Sidebar backends={backends} browseMode="inbox" directories={directories}
      threads={[]} inboxThreads={[]} loading creatingThread={undefined}
      selectedItemKey={undefined} onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined}
      pagedNavigation={{ presentationReady: true, resources: new Map([["lens", { id: "lens", loading: false,
        state: { ...createNavigationPageState(request), page } }]]), directories: [], selectedDirectoryKeys: undefined, connected: true,
        invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
        rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined }} />);
    expect(screen.getByText("Loading threads…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load more threads" })).toBeInTheDocument();
  });

  it("loads the next owner page only after explicit load more", async () => {
    const cappedThreads = Array.from({ length: 12 }, (_, index) => ({
      ...sharedThread,
      id: `thread-cap-${index + 1}`,
      title: `Capped thread ${index + 1}`,
    }));
    const directoryWithManyThreads = {
      ...directories[0],
      threadKeys: cappedThreads.map((thread) => `codex:${thread.id}`),
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directoryWithManyThreads]}
        inboxThreads={cappedThreads}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-cap-1"
        threads={cappedThreads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // 12 unpinned threads → only the first 10 render until expanded.
    expect(
      screen.getAllByRole("button", { name: /Capped thread \d+/ }),
    ).toHaveLength(10);
    expect(screen.queryByText("Capped thread 11")).not.toBeInTheDocument();

    await clickElement(screen.getByRole("button", { name: "Load more threads" }));

    expect(
      screen.getAllByRole("button", { name: /Capped thread \d+/ }),
    ).toHaveLength(12);
    expect(screen.getByText("Capped thread 12")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: "Load more threads" })).not.toBeInTheDocument();

  });

  it("opens a bounded owner range at an off-page selected thread", () => {
    const cappedThreads = Array.from({ length: 12 }, (_, index) => ({
      ...sharedThread,
      id: `thread-cap-${index + 1}`,
      title: `Capped thread ${index + 1}`,
    }));
    const directoryWithManyThreads = {
      ...directories[0],
      threadKeys: cappedThreads.map((thread) => `codex:${thread.id}`),
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directoryWithManyThreads]}
        inboxThreads={cappedThreads}
        loading={false}
        creatingThread={undefined}
        // thread-cap-12 sits in the overflow (beyond the cap of 10).
        selectedItemKey="codex:thread-cap-12"
        threads={cappedThreads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The selected row anchors a tail page; earlier membership stays unloaded.
    expect(
      screen.getAllByRole("button", { name: /Capped thread \d+/ }),
    ).toHaveLength(1);
    expect(screen.getByText("Capped thread 12")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Show less" }),
    ).not.toBeInTheDocument();
  });

  it("does not render a directory pin divider when no directory threads are pinned", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    expect(
      screen.queryByRole("separator", {
        name: "Pinned threads for PwrAgent",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "Hide unpinned threads for PwrAgent",
      }),
    ).not.toBeInTheDocument();
  });

  it("pins a same-directory thread after a pointer drag leaves its source", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const onReorderThreadPins = vi.fn(async () => undefined);
    const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
    const pinnedThread = {
      ...updatedSinceSeenThread,
      pinnedRank: "1024",
    };
    const directoryWithPinnedThread = {
      ...directories[0],
      threadKeys: ["codex:thread-1", "codex:thread-updated"],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directoryWithPinnedThread]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[sharedThread, pinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={onSetThreadPin}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
      />
    );

    const directoryThreads = screen.getByRole("button", {
      name: "Hide unpinned threads for PwrAgent",
    });
    const unpinnedRow = screen
      .getByRole("button", { name: /Cross-project cleanup/i })
      .closest(".thread-row-shell");
    startThreadPinPointerDrag(unpinnedRow!, { x: 50, y: 150 });
    const pinnedRow = screen
      .getByRole("button", { name: /Updated thread/i })
      .closest(".thread-row-shell");
    moveThreadPinPointer({ x: 50, y: 90 });
    expect(pinnedRow).not.toHaveClass("is-drop-target-before");
    expect(pinnedRow).not.toHaveClass("is-drop-target-after");
    const appendTarget = screen.getByRole("separator", {
      name: "Pin thread after pinned threads for PwrAgent",
    });
    await waitFor(() => {
      expect(appendTarget).toHaveClass("is-drop-target-before");
    });
    releaseThreadPinPointer({ x: 50, y: 90 });
    fireEvent.click(directoryThreads);

    expect(onSetThreadPin).toHaveBeenCalledWith(sharedThread, true);
    await waitFor(() => expect(onReorderThreadPins).toHaveBeenCalledWith([], {
      key: "codex:thread-1", anchorKey: "codex:thread-updated", placement: "after",
    }));
    expect(onSetDirectoryThreadsCollapsed).not.toHaveBeenCalled();
  });

  it("keeps wheel input on the normal renderer path during a pointer drag", async () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const row = screen
      .getByRole("button", { name: /Cross-project cleanup/i })
      .closest(".thread-row-shell") as HTMLElement;
    expect(row).not.toHaveAttribute("draggable", "true");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      bottom: 200,
      height: 100,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top: 100,
      width: 300,
      x: 0,
      y: 100,
    });
    const list = row.closest(".directory-list") as HTMLElement;
    const onWheel = vi.fn();
    list.addEventListener("wheel", onWheel);

    startThreadPinPointerDrag(row, { x: 50, y: 150 });
    moveThreadPinPointer({ x: 50, y: 90 });
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute(
        "data-native-drag-active",
      );
      expect(document.body.querySelector(".thread-row--drag-image"))
        .not.toBeNull();
    });

    const wheelEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 120,
    });
    list.dispatchEvent(wheelEvent);
    expect(onWheel).toHaveBeenCalledTimes(1);
    expect(wheelEvent.defaultPrevented).toBe(false);

    releaseThreadPinPointer({ x: 50, y: 90 });
    expect(document.documentElement).not.toHaveAttribute(
      "data-native-drag-active",
    );
  });

  it("cancels over the source and appends after leaving an empty pin section", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const onReorderThreadPins = vi.fn(async () => undefined);

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={onSetThreadPin}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
      />,
    );

    expect(
      screen.queryByRole("separator", {
        name: "Pin thread after pinned threads for PwrAgent",
      }),
    ).not.toBeInTheDocument();
    const mountedAppendTarget = container.querySelector(
      ".directory-row__pin-drop-slot",
    );
    expect(mountedAppendTarget).toHaveAttribute("aria-hidden", "true");

    const row = screen
      .getByRole("button", { name: /Cross-project cleanup/i })
      .closest(".thread-row-shell");
    vi.spyOn(row!, "getBoundingClientRect").mockReturnValue({
      bottom: 200,
      height: 100,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top: 100,
      width: 300,
      x: 0,
      y: 100,
    });
    startThreadPinPointerDrag(row!, { x: 50, y: 150 });
    moveThreadPinPointer({ x: 60, y: 160 });

    let appendTarget = screen.getByRole("separator", {
      name: "Pin thread after pinned threads for PwrAgent",
    });
    expect(appendTarget).toBe(mountedAppendTarget);
    expect(appendTarget).toHaveClass("is-drag-enabled");
    await waitFor(() => {
      expect(appendTarget).not.toHaveClass("is-drop-target-before");
    });
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 150 });
    });
    expect(onReorderThreadPins).not.toHaveBeenCalled();

    startThreadPinPointerDrag(row!, { x: 50, y: 150 });
    moveThreadPinPointer({ x: 50, y: 90 });
    appendTarget = screen.getByRole("separator", {
      name: "Pin thread after pinned threads for PwrAgent",
    });
    await waitFor(() => {
      expect(appendTarget).toHaveClass("is-drop-target-before");
    });

    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 90 });
    });
    expect(onSetThreadPin).toHaveBeenCalledWith(sharedThread, true);
    expect(onReorderThreadPins).not.toHaveBeenCalled();
  });

  it("nests a dragged pin on the middle of another pin and keeps its edges for order", async () => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    const onSetThreadParent = vi.fn(async () => undefined);
    const first = { ...sharedThread, id: "thread-first", title: "First pin", pinnedRank: "1024" };
    const second = { ...sharedThread, id: "thread-second", title: "Second pin", pinnedRank: "2048" };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[{ ...directories[0]!, ...{ threadKeys: ["codex:thread-first", "codex:thread-second"] } }]}
        inboxThreads={[first, second]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-first"
        threads={[first, second]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={vi.fn(async () => undefined)}
        onReorderThreadPins={onReorderThreadPins}
        onSetThreadParent={onSetThreadParent}
        onSelectThread={() => undefined}
      />,
    );

    const row = (name: RegExp) => screen.getByRole("button", { name }).closest<HTMLElement>(".thread-row-shell")!;
    mockElementRect(row(/First pin/), 0, 40);
    mockElementRect(row(/Second pin/), 40, 40);

    startThreadPinPointerDrag(row(/Second pin/), { x: 50, y: 60 });
    // The top quarter of the other pin is still the order line.
    moveThreadPinPointer({ x: 50, y: 4 });
    await waitFor(() => expect(row(/First pin/)).toHaveClass("is-drop-target-before"));
    // Its middle nests.
    moveThreadPinPointer({ x: 50, y: 20 });
    await waitFor(() => expect(row(/First pin/)).toHaveClass("is-drop-target-inside"));
    expect(row(/First pin/)).not.toHaveClass("is-drop-target-before");
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 20 });
    });

    expect(onSetThreadParent).toHaveBeenCalledWith(second, "thread-first", "codex", true);
    expect(onReorderThreadPins).not.toHaveBeenCalled();
  });

  it("keeps a dragged pin at top when it drops on the slot below the kept pins", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const onReorderThreadPins = vi.fn(async () => undefined);
    const kept = {
      ...sharedThread,
      id: "thread-kept",
      title: "Release manager",
      pinnedRank: String(-(2 ** 40)),
    };
    const ordinary = {
      ...sharedThread,
      id: "thread-ordinary",
      title: "Fresh pin",
      pinnedRank: "1024",
    };

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0]!,
            ...{ threadKeys: ["codex:thread-kept", "codex:thread-ordinary"] },
          },
        ]}
        inboxThreads={[kept, ordinary]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-kept"
        threads={[kept, ordinary]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={onSetThreadPin}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
      />,
    );

    // The slot mounts below the last kept pin, hidden until a drag starts.
    const slot = container.querySelector(
      ".directory-row__keep-top-slot",
    ) as HTMLElement;
    expect(slot).toHaveTextContent("Keep at top");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(slot).not.toHaveClass("is-drag-enabled");
    const keptRow = screen
      .getByRole("button", { name: /Release manager/i })
      .closest(".thread-row-shell") as HTMLElement;
    const ordinaryRow = screen
      .getByRole("button", { name: /Fresh pin/i })
      .closest(".thread-row-shell") as HTMLElement;
    expect(keptRow.compareDocumentPosition(slot)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot.compareDocumentPosition(ordinaryRow)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const rect = (top: number, height: number): DOMRect => ({
      bottom: top + height,
      height,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top,
      width: 300,
      x: 0,
      y: top,
    });
    // The opened slot is a box of its own between the tiers: it overlaps
    // neither the last kept row nor the first ordinary row.
    vi.spyOn(keptRow, "getBoundingClientRect").mockReturnValue(rect(50, 50));
    vi.spyOn(slot, "getBoundingClientRect").mockReturnValue(rect(104, 34));
    vi.spyOn(ordinaryRow, "getBoundingClientRect").mockReturnValue(rect(142, 50));

    startThreadPinPointerDrag(ordinaryRow, { x: 50, y: 175 });
    moveThreadPinPointer({ x: 50, y: 120 });
    expect(slot).toHaveClass("is-drag-enabled");
    expect(
      screen.getByRole("separator", {
        name: "Keep thread at top of pinned threads for PwrAgent",
      }),
    ).toBe(slot);
    await waitFor(() => {
      expect(slot).toHaveClass("is-drop-target-before");
    });
    // The held card covers the slot, so it carries the outcome itself.
    expect(
      document.body.querySelector(".thread-row--drag-image .thread-row__drop-label"),
    ).toHaveTextContent("Keep at top");

    releaseThreadPinPointer({ x: 50, y: 120 });
    await waitFor(() => {
      expect(onReorderThreadPins).toHaveBeenCalledWith([], {
        key: "codex:thread-ordinary",
        keepAtTop: true,
      });
    });
    expect(onSetThreadPin).not.toHaveBeenCalled();
  });

  it("keeps the top of the ordinary pins droppable below the Keep at top slot", async () => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    const kept = {
      ...sharedThread,
      id: "thread-kept",
      title: "Release manager",
      pinnedRank: String(-(2 ** 40)),
    };
    const fresh = {
      ...sharedThread,
      id: "thread-fresh",
      title: "Fresh pin",
      pinnedRank: "1024",
    };
    const old = {
      ...sharedThread,
      id: "thread-old",
      title: "Old pin",
      pinnedRank: "2048",
    };

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0]!,
            ...{
              threadKeys: [
                "codex:thread-kept",
                "codex:thread-fresh",
                "codex:thread-old",
              ],
            },
          },
        ]}
        inboxThreads={[kept, fresh, old]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-kept"
        threads={[kept, fresh, old]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
      />,
    );

    const slot = container.querySelector(
      ".directory-row__keep-top-slot",
    ) as HTMLElement;
    const rowFor = (name: RegExp): HTMLElement => screen
      .getByRole("button", { name })
      .closest(".thread-row-shell") as HTMLElement;
    const keptRow = rowFor(/Release manager/i);
    const freshRow = rowFor(/Fresh pin/i);
    const oldRow = rowFor(/Old pin/i);
    const rect = (top: number, height: number): DOMRect => ({
      bottom: top + height,
      height,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top,
      width: 300,
      x: 0,
      y: top,
    });
    vi.spyOn(keptRow, "getBoundingClientRect").mockReturnValue(rect(50, 50));
    vi.spyOn(slot, "getBoundingClientRect").mockReturnValue(rect(104, 34));
    vi.spyOn(freshRow, "getBoundingClientRect").mockReturnValue(rect(142, 50));
    vi.spyOn(oldRow, "getBoundingClientRect").mockReturnValue(rect(196, 50));
    const dropLabel = (): Element | null => document.body.querySelector(
      ".thread-row--drag-image .thread-row__drop-label",
    );

    // The top half of the first ordinary row is the top of the ordinary
    // pins, not Keep at top: the slot above it is a box of its own.
    startThreadPinPointerDrag(oldRow, { x: 50, y: 220 });
    moveThreadPinPointer({ x: 50, y: 150 });
    await waitFor(() => {
      expect(freshRow).toHaveClass("is-drop-target-before");
    });
    expect(slot).toHaveClass("is-drag-enabled");
    expect(slot).not.toHaveClass("is-drop-target-before");
    expect(dropLabel()).toBeNull();
    releaseThreadPinPointer({ x: 50, y: 150 });
    await waitFor(() => {
      expect(onReorderThreadPins).toHaveBeenCalledWith(expect.any(Array), {
        key: "codex:thread-old",
        anchorKey: "codex:thread-fresh",
        placement: "before",
      });
    });

    // A kept pin dropped there adopts the ordinary tier through its anchor.
    onReorderThreadPins.mockClear();
    startThreadPinPointerDrag(keptRow, { x: 50, y: 60 });
    moveThreadPinPointer({ x: 50, y: 150 });
    await waitFor(() => {
      expect(freshRow).toHaveClass("is-drop-target-before");
    });
    releaseThreadPinPointer({ x: 50, y: 150 });
    await waitFor(() => {
      expect(onReorderThreadPins).toHaveBeenCalledWith(expect.any(Array), {
        key: "codex:thread-kept",
        anchorKey: "codex:thread-fresh",
        placement: "before",
      });
    });

    // The lower half of the last kept row still ends the kept tier.
    onReorderThreadPins.mockClear();
    startThreadPinPointerDrag(oldRow, { x: 50, y: 220 });
    moveThreadPinPointer({ x: 50, y: 90 });
    await waitFor(() => {
      expect(keptRow).toHaveClass("is-drop-target-after");
    });
    releaseThreadPinPointer({ x: 50, y: 90 });
    await waitFor(() => {
      expect(onReorderThreadPins).toHaveBeenCalledWith(expect.any(Array), {
        key: "codex:thread-old",
        anchorKey: "codex:thread-kept",
        placement: "after",
      });
    });
    expect(onReorderThreadPins).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ keepAtTop: expect.anything() }),
    );
  });

  it.each(["local", "mounted remote", "off-page local", "off-page mounted remote"] as const)("stops keeping a %s pin dropped after the pins when every pin is kept", async (owner) => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    const keptFirst: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-kept-first",
      title: "Release manager",
      pinnedRank: String(-(2 ** 40)),
      ...(owner.includes("mounted remote") ? {
        linkedDirectories: [{ id: "owner-repo", label: "PwrAgent", path: "/owner/github/PwrAgent", kind: "local" as const }],
        federation: {
          ref: { backend: "codex" as const, target: { scope: "remote" as const, instanceId: "peer" }, threadId: "thread-kept-first" },
          instanceLabel: "Peer",
        },
      } : {}),
    };
    const keptSecond = {
      ...sharedThread,
      id: "thread-kept-second",
      title: "Triage lead",
      pinnedRank: String(-(2 ** 40) + 1024),
    };
    const unpinned = {
      ...sharedThread,
      id: "thread-unpinned",
      title: "Loose thread",
      pinnedRank: undefined,
    };

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0]!,
            ...{
              threadKeys: [
                threadSummaryIdentityKey(keptFirst),
                "codex:thread-kept-second",
                "codex:thread-unpinned",
              ],
            },
          },
        ]}
        inboxThreads={[keptFirst, keptSecond, unpinned]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={threadSummaryIdentityKey(keptFirst)}
        threads={[keptFirst, keptSecond, unpinned]}
        pagedNavigation={owner.startsWith("off-page")
          ? offPageSelectedPinNavigation([keptFirst, keptSecond, unpinned], keptFirst) : undefined}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
      />,
    );

    const sourceRow = screen
      .getByRole("button", { name: /Release manager/i })
      .closest(".thread-row-shell") as HTMLElement;
    const appendTarget = container.querySelector(
      ".directory-row__pin-drop-slot",
    ) as HTMLElement;
    const rect = (top: number, height: number): DOMRect => ({
      bottom: top + height,
      height,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top,
      width: 300,
      x: 0,
      y: top,
    });
    vi.spyOn(sourceRow, "getBoundingClientRect").mockReturnValue(rect(50, 50));
    vi.spyOn(appendTarget, "getBoundingClientRect").mockReturnValue(rect(150, 32));

    startThreadPinPointerDrag(sourceRow, { x: 50, y: 75 });
    moveThreadPinPointer({ x: 50, y: 165 });
    await waitFor(() => {
      expect(appendTarget).toHaveClass("is-drop-target-before");
    });

    releaseThreadPinPointer({ x: 50, y: 165 });
    await waitFor(() => {
      expect(onReorderThreadPins).toHaveBeenCalledWith([], {
        key: threadSummaryIdentityKey(keptFirst),
        keepAtTop: false,
      });
    });
  });

  it.each(["local", "mounted remote", "off-page local", "off-page mounted remote"] as const)("opens a ghost Keep at top slot for a %s pin while the lane is empty", async (owner) => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    const first = {
      ...sharedThread,
      id: "thread-first",
      title: "Fresh pin",
      pinnedRank: "1024",
    };
    const second: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-second",
      title: "Release manager",
      pinnedRank: "2048",
      ...(owner.includes("mounted remote") ? {
        linkedDirectories: [{ id: "owner-repo", label: "PwrAgent", path: "/owner/github/PwrAgent", kind: "local" as const }],
        federation: {
          ref: { backend: "codex" as const, target: { scope: "remote" as const, instanceId: "peer" }, threadId: "thread-second" },
          instanceLabel: "Peer",
        },
      } : {}),
    };

    const { container } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0]!,
            ...{ threadKeys: [threadSummaryIdentityKey(first), threadSummaryIdentityKey(second)] },
          },
        ]}
        inboxThreads={[first, second]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={owner.startsWith("off-page") ? threadSummaryIdentityKey(second) : threadSummaryIdentityKey(first)}
        threads={[first, second]}
        pagedNavigation={owner.startsWith("off-page")
          ? offPageSelectedPinNavigation([first, second], second) : undefined}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
      />,
    );

    // No pin is kept yet, so the lane's target is a ghost slot above the
    // pins, leaving the top of the pins as the ordinary drop point.
    const ghost = container.querySelector(
      ".directory-row__keep-top-slot",
    ) as HTMLElement;
    expect(ghost).toHaveTextContent("Keep at top");
    expect(ghost).toHaveAttribute("aria-hidden", "true");
    expect(ghost).not.toHaveClass("is-drag-enabled");
    const firstRow = screen
      .getByRole("button", { name: /Fresh pin/i })
      .closest(".thread-row-shell") as HTMLElement;
    expect(ghost.compareDocumentPosition(firstRow)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const sourceRow = screen
      .getByRole("button", { name: /Release manager/i })
      .closest(".thread-row-shell") as HTMLElement;
    const rect = (top: number, height: number): DOMRect => ({
      bottom: top + height,
      height,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top,
      width: 300,
      x: 0,
      y: top,
    });
    vi.spyOn(ghost, "getBoundingClientRect").mockReturnValue(rect(40, 34));
    vi.spyOn(firstRow, "getBoundingClientRect").mockReturnValue(rect(90, 50));
    vi.spyOn(sourceRow, "getBoundingClientRect").mockReturnValue(rect(150, 50));

    startThreadPinPointerDrag(sourceRow, { x: 50, y: 175 });
    moveThreadPinPointer({ x: 50, y: 55 });
    expect(ghost).toHaveClass("is-drag-enabled");
    await waitFor(() => {
      expect(ghost).toHaveClass("is-drop-target-before");
    });

    releaseThreadPinPointer({ x: 50, y: 55 });
    await waitFor(() => {
      expect(onReorderThreadPins).toHaveBeenCalledWith([], {
        key: threadSummaryIdentityKey(second),
        keepAtTop: true,
      });
    });
    expect(ghost).not.toHaveClass("is-drag-enabled");
  });

  it("uses the source row's live bounds after directory-list scrolling", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const onReorderThreadPins = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSetThreadPin={onSetThreadPin}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
      />,
    );

    const row = screen
      .getByRole("button", { name: /Cross-project cleanup/i })
      .closest(".thread-row-shell");
    const sourceBounds = vi.spyOn(row!, "getBoundingClientRect");
    sourceBounds.mockReturnValue({
      bottom: 200,
      height: 100,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top: 100,
      width: 300,
      x: 0,
      y: 100,
    });
    startThreadPinPointerDrag(row!, { x: 50, y: 150 });
    moveThreadPinPointer({ x: 50, y: 90 });
    const appendTarget = screen.getByRole("separator", {
      name: "Pin thread after pinned threads for PwrAgent",
    });
    await waitFor(() => {
      expect(appendTarget).toHaveClass("is-drop-target-before");
    });

    sourceBounds.mockReturnValue({
      bottom: 120,
      height: 100,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top: 20,
      width: 300,
      x: 0,
      y: 20,
    });
    fireEvent.scroll(row!.closest(".directory-list")!);
    await waitFor(() => {
      expect(appendTarget).not.toHaveClass("is-drop-target-before");
    });

    moveThreadPinPointer({ x: 50, y: 150 });
    await waitFor(() => {
      expect(appendTarget).toHaveClass("is-drop-target-before");
    });
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 150 });
    });
    expect(onSetThreadPin).toHaveBeenCalledWith(sharedThread, true);
    expect(onReorderThreadPins).not.toHaveBeenCalled();
  });

  it("keeps an escaped directory pin drag canceled through release", async () => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    const onRequestComposerFocus = vi.fn();

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onRequestComposerFocus={onRequestComposerFocus}
        onSelectThread={() => undefined}
      />,
    );

    const openRow = screen.getByRole("button", { name: /Cross-project cleanup/i });
    const row = openRow.closest(".thread-row-shell");
    vi.spyOn(row!, "getBoundingClientRect").mockReturnValue({
      bottom: 200,
      height: 100,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top: 100,
      width: 300,
      x: 0,
      y: 100,
    });
    startThreadPinPointerDrag(row!, { x: 50, y: 150 });
    moveThreadPinPointer({ x: 50, y: 90 });
    const appendTarget = screen.getByRole("separator", {
      name: "Pin thread after pinned threads for PwrAgent",
    });
    await waitFor(() => {
      expect(appendTarget).toHaveClass("is-drop-target-before");
    });

    act(() => openRow.focus());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.keyDown(openRow, { key: "Escape" });
    act(() => vi.advanceTimersByTime(0));
    expect(
      screen.queryByRole("separator", {
        name: "Pin thread after pinned threads for PwrAgent",
      }),
    ).not.toBeInTheDocument();
    expect(openRow).toHaveFocus();
    expect(onRequestComposerFocus).not.toHaveBeenCalled();
    releaseThreadPinPointer({ x: 50, y: 90 });
    expect(onReorderThreadPins).not.toHaveBeenCalled();
  });

  it("shows directory drop targets for pinned row edges and the append slot", async () => {
    // Pin reorder-by-drag lives only where a pinned section is rendered: each
    // project in Directories, and the Pinned group of Updated and Created
    // (pinned-group.test.tsx).
    const firstPinnedThread = {
      ...sharedThread,
      pinnedRank: "1024",
    };
    const secondPinnedThread = {
      ...updatedSinceSeenThread,
      pinnedRank: "2048",
    };
    const unpinnedThread = {
      ...sharedThread,
      id: "thread-unpinned",
      title: "Unpinned thread",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          {
            ...directories[0]!,
          },
        ]}
        inboxThreads={[firstPinnedThread, secondPinnedThread, unpinnedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[firstPinnedThread, secondPinnedThread, unpinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const draggedRow = screen
      .getByRole("button", { name: /Cross-project cleanup/i })
      .closest(".thread-row-shell");
    expect(draggedRow).not.toBeNull();
    startThreadPinPointerDrag(draggedRow!, { x: 50, y: 150 });

    const pinnedRow = screen
      .getByRole("button", { name: /Updated thread/i })
      .closest(".thread-row-shell");
    expect(pinnedRow).not.toBeNull();
    vi.spyOn(pinnedRow!, "getBoundingClientRect").mockReturnValue({
      bottom: 100,
      height: 100,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top: 0,
      width: 300,
      x: 0,
      y: 0,
    });

    moveThreadPinPointer({ x: 50, y: 25 });
    await waitFor(() => {
      expect(pinnedRow).toHaveClass("is-drop-target-before");
    });

    moveThreadPinPointer({ x: 50, y: 75 });
    await waitFor(() => {
      expect(pinnedRow).not.toHaveClass("is-drop-target-before");
      expect(pinnedRow).toHaveClass("is-drop-target-after");
    });

    const appendTarget = screen.getByRole("separator", {
      name: "Pin thread after pinned threads for PwrAgent",
    });
    vi.spyOn(appendTarget, "getBoundingClientRect").mockReturnValue({
      bottom: 132,
      height: 32,
      left: 0,
      right: 300,
      toJSON: () => ({}),
      top: 100,
      width: 300,
      x: 0,
      y: 100,
    });
    moveThreadPinPointer({ x: 50, y: 115 });
    await waitFor(() => {
      expect(pinnedRow).not.toHaveClass("is-drop-target-before");
      expect(pinnedRow).not.toHaveClass("is-drop-target-after");
      expect(appendTarget).toHaveClass("is-drop-target-before");
    });
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 115 });
    });
  });

  it("renders no pinned section or drag affordance in the Inbox lens when pins stay in place", () => {
    const pinnedThread = {
      ...updatedSinceSeenThread,
      pinnedRank: "1024",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        pinnedThreadsOnTop={false}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread, pinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    expect(
      screen.queryByRole("separator", { name: /Unpinned threads/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Pinned \d/ })).not.toBeInTheDocument();
    for (const title of [/Cross-project cleanup/i, /Updated thread/i]) {
      const shell = screen
        .getByRole("button", { name: title })
        .closest(".thread-row-shell");
      expect(shell).not.toHaveAttribute("draggable", "true");
      expect(shell).not.toHaveClass("is-draggable");
    }
  });

  it("ignores attempts to drop a thread on another directory pin divider", () => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    const projectBPinnedThread = {
      ...sharedThread,
      id: "thread-project-b-pinned",
      title: "Project B pinned setup",
      pinnedRank: "2048",
      linkedDirectories: [
        {
          id: "dir-b",
          label: "ProjectB",
          path: "/Users/fixture-user/pwrdrvr/ProjectB",
          kind: "local" as const,
        },
      ],
    };
    const projectBUnpinnedThread = {
      ...projectBPinnedThread,
      id: "thread-project-b-unpinned",
      title: "Project B setup",
      pinnedRank: undefined,
    };
    const projectBDirectory: NavigationDirectorySummary = {
      key: "directory:/Users/fixture-user/pwrdrvr/ProjectB",
      kind: "directory",
      label: "ProjectB",
      path: "/Users/fixture-user/pwrdrvr/ProjectB",
      threadKeys: ["codex:thread-project-b-pinned", "codex:thread-project-b-unpinned"],
      needsAttentionCount: 0,
      latestUpdatedAt: projectBPinnedThread.updatedAt,
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[directories[0], projectBDirectory]}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread, projectBPinnedThread, projectBUnpinnedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={async () => undefined}
      />
    );

    const projectBSummary = screen
      .getAllByRole("button", { name: /ProjectB/i })
      .find((button) => button.getAttribute("aria-expanded") === "false");
    expect(projectBSummary).toBeDefined();

    fireEvent.click(projectBSummary!);
    fireEvent.drop(
      screen.getByRole("button", {
        name: "Hide unpinned threads for ProjectB",
      }),
      { dataTransfer: createDataTransfer("codex:thread-1") },
    );

    expect(onReorderThreadPins).not.toHaveBeenCalled();
  });

  it("shows copy actions below the thread context menu divider", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("separator")).toHaveLength(2);
    expect(within(menu).getAllByRole("menuitem").map(menuItemLabel)).toEqual([
      "Archive Thread",
      "Rename Thread",
      "Copy Thread Link",
      "Copy Thread ID",
      "Copy Worktree Path",
      "Copy Branch Name",
    ]);
  });

  it("marks a read thread unread from the thread context menu", async () => {
    const readThread: NavigationThreadSummary = {
      ...sharedThread,
      inbox: {
        inInbox: false,
        lastSeenUpdatedAt: sharedThread.updatedAt,
      },
    };
    const onMarkThreadUnread = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[readThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[readThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onMarkThreadUnread={onMarkThreadUnread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    await clickElement(screen.getByRole("menuitem", { name: "Mark Unread" }));

    expect(onMarkThreadUnread).toHaveBeenCalledWith(readThread);
    expect(screen.queryByRole("menuitem", { name: "Mark Unread" }))
      .not.toBeInTheDocument();
  });

  it("marks an unread Attention thread read from the thread context menu", async () => {
    const onMarkThreadsSeen = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="attention"
        directories={directories}
        inboxThreads={[updatedSinceSeenThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[updatedSinceSeenThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onMarkThreadsSeen={onMarkThreadsSeen}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    await clickElement(screen.getByRole("menuitem", { name: "Mark Read" }));

    expect(onMarkThreadsSeen).toHaveBeenCalledWith([updatedSinceSeenThread]);
    expect(screen.queryByRole("menuitem", { name: "Mark Read" }))
      .not.toBeInTheDocument();
  });

  it("omits Mark Unread for an already-unread thread", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[updatedSinceSeenThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-updated"
        threads={[updatedSinceSeenThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onMarkThreadUnread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    expect(screen.queryByRole("menuitem", { name: "Mark Unread" }))
      .not.toBeInTheDocument();
  });

  it("offers Send to Another Machine for a thread this window owns", async () => {
    const onSendThreadToMachine = vi.fn();
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onArchiveThread={async () => undefined}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSendThreadToMachine={onSendThreadToMachine}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    const menu = screen.getByRole("menu");
    // It closes the thread's own management items; Archive sits above with
    // Settle, where the actions that put a thread away live.
    const send = within(menu).getByRole("menuitem", { name: "Send to Another Machine…" });
    expect(send.parentElement!.lastElementChild).toBe(send);
    expect(send.parentElement).not.toContainElement(within(menu).getByRole("menuitem", { name: "Archive Thread" }));
    await clickElement(screen.getByRole("menuitem", { name: "Send to Another Machine…" }));

    expect(onSendThreadToMachine).toHaveBeenCalledWith(sharedThread);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("sends a selection to Move Work to Another Machine with exactly those threads", async () => {
    resetEvacuationUi();
    const threads = ["Open", "Menu target", "Added"].map((title, index) => ({
      ...sharedThread, id: `thread-${index}`, title,
    }));
    render(<Sidebar backends={backends} browseMode="recents" directories={directories}
      inboxThreads={threads} threads={threads} loading={false} selectedItemKey={threadSummaryIdentityKey(threads[0]!)}
      onSelectThread={() => undefined} onBrowseModeChange={() => undefined} onSendThreadToMachine={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />);
    const row = (title: string) => screen.getByRole("button", { name: title });
    fireEvent.contextMenu(row("Menu target"));
    pressEscape();
    fireEvent.click(row("Added"), { metaKey: true });
    fireEvent.contextMenu(row("Added"));
    expect(screen.queryByRole("menuitem", { name: "Send to Another Machine…" })).toBeNull();
    await clickElement(screen.getByRole("menuitem", { name: "Send 2 Threads to Another Machine…" }));
    expect(readEvacuationUi()).toMatchObject({
      view: "dialog",
      request: { threadKeys: [threadSummaryIdentityKey(threads[1]!), threadSummaryIdentityKey(threads[2]!)] },
    });
    resetEvacuationUi();
  });

  it("leaves the selection item out when any selected thread cannot go", () => {
    const owned = { ...sharedThread, id: "thread-a", title: "Owned" };
    const moved: NavigationThreadSummary = {
      ...sharedThread, id: "thread-b", title: "Already moved",
      lock: { lockedAt: 1, source: "handoff", continuation: {
        instanceId: "peer-studio", backend: "codex", threadId: "t9", handoffId: "h1", movedAt: 1,
      } },
    };
    const threads = [owned, moved];
    render(<Sidebar backends={backends} browseMode="recents" directories={directories}
      inboxThreads={threads} threads={threads} loading={false} selectedItemKey={undefined}
      onSelectThread={() => undefined} onBrowseModeChange={() => undefined} onSendThreadToMachine={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Owned" }), { metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: /^Already moved/ }), { metaKey: true });
    fireEvent.contextMenu(screen.getByRole("button", { name: "Owned" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /to Another Machine/ })).toBeNull();
  });

  it("offers Send to Another Machine on any backend, but not for a thread that already moved", () => {
    const claudeThread: NavigationThreadSummary = { ...sharedThread, source: "claude", title: "Claude thread" };
    const movedThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-moved",
      title: "Moved thread",
      lock: {
        lockedAt: 1,
        source: "handoff",
        continuation: {
          instanceId: "peer-studio",
          backend: "claude",
          threadId: "thread-9",
          handoffId: "handoff-1",
          instanceLabel: "Studio",
          movedAt: 1,
        },
      },
    };
    const sidebar = (thread: NavigationThreadSummary) => (
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[thread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={`${thread.source}:${thread.id}`}
        threads={[thread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSendThreadToMachine={() => undefined}
      />
    );
    const { rerender } = render(sidebar(claudeThread));
    fireEvent.contextMenu(screen.getByRole("button", { name: "Claude thread" }));
    expect(screen.getByRole("menuitem", { name: "Send to Another Machine…" })).toBeInTheDocument();
    pressEscape();

    rerender(sidebar(movedThread));
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Moved thread/ }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Send to Another Machine…" })).toBeNull();
  });

  it("omits Send to Another Machine without a receiver or for a peer's thread", () => {
    const peerThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-peer",
      title: "Peer thread",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-laptop" },
          threadId: "thread-peer",
        },
        instanceLabel: "Laptop",
        peerStatus: "connected",
        capabilities: ["turn_control"],
      },
    };
    const { rerender } = render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    expect(screen.queryByRole("menuitem", { name: "Send to Another Machine…" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    rerender(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[peerThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-peer"
        threads={[peerThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSendThreadToMachine={() => undefined}
      />
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "Peer thread" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Send to Another Machine…" })).toBeNull();
  });

  it("offers Continue After beside Lock Thread, counting the thread's waiting registrations", async () => {
    const onContinueAfter = vi.fn();
    render(
      <ThreadDependencyIndicatorsContext.Provider value={{
        byThreadKey: new Map([[threadSummaryIdentityKey(sharedThread), { count: 2, label: "2 waiting", alert: false, tooltip: "", mergeHeld: false, card: { after: true, lead: "Producer", more: 1 } }]]),
      }}>
        <Sidebar
          backends={backends}
          browseMode="recents"
          directories={directories}
          inboxThreads={[sharedThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-1"
          threads={[sharedThread]}
          onBrowseModeChange={() => undefined}
          onContinueAfter={onContinueAfter}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          onSetThreadLock={async () => undefined}
        />
      </ThreadDependencyIndicatorsContext.Provider>
    );

    const trigger = screen.getByRole("button", { name: "Open thread actions" });
    trigger.focus();
    fireEvent.click(trigger);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    const lock = items.findIndex((item) => menuItemLabel(item) === "Lock Thread…");
    expect(items[lock + 1]).toHaveAccessibleName("Continue After, 2 waiting");
    await clickElement(screen.getByRole("menuitem", { name: "Continue After, 2 waiting" }));

    // The menu item is gone once the dialog opens, so focus returns to the
    // control that opened the menu.
    expect(onContinueAfter).toHaveBeenCalledWith(sharedThread, expect.objectContaining({ current: trigger }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("omits Continue After without a dialog to open, and offers it for a peer's thread", () => {
    const peerThread: NavigationThreadSummary = {
      ...sharedThread,
      id: "thread-peer",
      title: "Peer thread",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-laptop" },
          threadId: "thread-peer",
        },
        instanceLabel: "Laptop",
        peerStatus: "connected",
        capabilities: ["turn_control"],
      },
    };
    const { rerender } = render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    expect(screen.queryByRole("menuitem", { name: /Continue After/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    rerender(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[peerThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-peer"
        threads={[peerThread]}
        onBrowseModeChange={() => undefined}
        onContinueAfter={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "Peer thread" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // The owner keeps the wait; this window asks it.
    expect(screen.getByRole("menuitem", { name: "Continue After…" })).toBeInTheDocument();
  });

  it("flips the thread actions menu above the overflow button near the viewport bottom", () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 640,
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.classList.contains("thread-context-menu")) {
          return {
            bottom: 680,
            height: 150,
            left: 420,
            right: 588,
            top: 530,
            width: 168,
            x: 420,
            y: 530,
            toJSON: () => ({}),
          };
        }
        if (this.getAttribute("aria-label") === "Open thread actions") {
          return {
            bottom: 530,
            height: 26,
            left: 420,
            right: 450,
            top: 500,
            width: 30,
            x: 420,
            y: 500,
            toJSON: () => ({}),
          };
        }
        return {
          bottom: 0,
          height: 0,
          left: 0,
          right: 0,
          top: 0,
          width: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      }
    );

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    expect(screen.getByRole("menu")).toHaveStyle({
      left: "420px",
      top: "346px",
    });
  });

  it("copies thread context menu values", () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });

    const renderMenu = (): void => {
      render(
        <Sidebar
          backends={backends}
          browseMode="recents"
          directories={directories}
          inboxThreads={[sharedThread]}
          loading={false}
          creatingThread={undefined}
          selectedItemKey="codex:thread-1"
          threads={[sharedThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          onArchiveThread={async () => undefined}
        />
      );
      fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    };

    renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Thread ID" }));
    cleanup();

    renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Worktree Path" }));
    cleanup();

    renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Branch Name" }));

    expect(copyText).toHaveBeenNthCalledWith(1, "thread-1");
    expect(copyText).toHaveBeenNthCalledWith(
      2,
      "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent"
    );
    expect(copyText).toHaveBeenNthCalledWith(3, "codex/thread-centric-ui");
  });

  it("copies diagnostics for the menu's thread without selecting it", () => {
    const onCopyThreadDiagnostics = vi.fn();
    const onSelectThread = vi.fn();
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:some-other-thread"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={onSelectThread}
        onArchiveThread={async () => undefined}
        onCopyThreadDiagnostics={onCopyThreadDiagnostics}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy Diagnostics Info" }),
    );

    expect(onCopyThreadDiagnostics).toHaveBeenCalledTimes(1);
    expect(onCopyThreadDiagnostics).toHaveBeenCalledWith(sharedThread);
    expect(onSelectThread).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(threadCard(screen.getByRole("button", { name: sharedThread.title }))).not.toHaveClass("is-selected");
  });

  it("omits Copy Diagnostics Info without a handler", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    expect(
      screen.queryByRole("menuitem", { name: "Copy Diagnostics Info" }),
    ).not.toBeInTheDocument();
  });

  it("hides optional copy actions without matching thread metadata", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[
          {
            ...sharedThread,
            gitBranch: undefined,
            linkedDirectories: [
              {
                id: "dir-a",
                label: "PwrAgent",
                path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                kind: "local" as const,
              },
            ],
          },
        ]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[
          {
            ...sharedThread,
            gitBranch: undefined,
            linkedDirectories: [
              {
                id: "dir-a",
                label: "PwrAgent",
                path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                kind: "local" as const,
              },
            ],
          },
        ]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    expect(screen.queryByRole("menuitem", { name: "Copy Worktree Path" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Copy Branch Name" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Copy Thread ID" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Copy Local Path" })).toBeInTheDocument();
  });

  it("hides archive actions when the backend does not support archiving", () => {
    const backendsWithoutArchive = backends.map((backend) =>
      backend.kind === "codex"
        ? {
            ...backend,
            capabilities: {
              ...backend.capabilities,
              archiveThread: false,
            },
          }
        : backend
    );

    render(
      <Sidebar
        backends={backendsWithoutArchive}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));

    expect(screen.getByRole("menuitem", { name: "Rename Thread" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Archive Thread" })).not.toBeInTheDocument();
  });

  it("renames a thread from the thread context menu", () => {
    const onRenameThread = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={onRenameThread}
      />
    );

    const threadRowCard = threadCard(screen.getByText("Cross-project cleanup"));
    fireEvent.contextMenu(threadRowCard, { clientX: 12, clientY: 34 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename Thread" }));

    // The row's title becomes the field: no dialog.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Thread name" });
    fireEvent.change(input, { target: { value: "  Renamed cleanup  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onRenameThread).toHaveBeenCalledWith(sharedThread, "Renamed cleanup");
    expect(screen.queryByRole("textbox", { name: "Thread name" })).not.toBeInTheDocument();
  });

  it.each((["attention", "drafts", "inbox", "recents", "directories"] as const).flatMap((browseMode) =>
    [".thread-row__open", ".thread-row", ".thread-row__chips", ".thread-row__status-indicator"].map((clickSurface) => ({ browseMode, clickSurface })),
  ))(
    "renames a thread after the native double-click sequence in $browseMode from $clickSurface",
    ({ browseMode, clickSurface }) => {
      const onRenameThread = vi.fn(async () => undefined);
      const onSelectThread = vi.fn();
      render(
        <Sidebar
          backends={backends}
          browseMode={browseMode}
          draftThreadKeys={{ "codex:thread-1": true }}
          directories={directories}
          inboxThreads={[sharedThread]}
          loading={false}
          threads={[sharedThread]}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={onSelectThread}
          onRenameThread={onRenameThread}
        />,
      );
      if (browseMode === "directories") {
        fireEvent.click(screen.getByRole("button", { name: "PwrAgent, 1, 1 thread to review" }));
      }
      const row = screen.getByRole("button", { name: sharedThread.title });
      const card = row.closest(".thread-row")!;
      const target = clickSurface === ".thread-row" ? card : card.querySelector<HTMLElement>(clickSurface)!;
      expect(target).toBeInTheDocument();
      for (const detail of [1, 2]) {
        fireEvent.pointerDown(target, { pointerType: "mouse", button: 0 });
        fireEvent.mouseDown(target, { button: 0, detail });
        act(() => {
          if (target === row) row.focus();
          else (document.activeElement as HTMLElement).blur();
        }); // jsdom does not apply mousedown's focus default.
        fireEvent.pointerUp(target, { pointerType: "mouse", button: 0 });
        fireEvent.mouseUp(target, { button: 0, detail });
        fireEvent.click(target, { button: 0, detail });
        expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull();
        expect(row).toHaveFocus();
        expect(onSelectThread).toHaveBeenLastCalledWith(sharedThread, {
          focusComposer: true,
          focusOrigin: row,
        });
      }
      fireEvent.doubleClick(target, { button: 0, detail: 2 });
      expect(onSelectThread).toHaveBeenCalledTimes(2);
      const input = screen.getByRole("textbox", { name: "Thread name" });
      expect(input.closest("[data-thread-key]")).toHaveAttribute("data-thread-key", "codex:thread-1");
      expect(input).toHaveFocus();
      expect(input).toHaveValue(sharedThread.title);
      expect((input as HTMLInputElement).selectionStart).toBe(0);
      expect((input as HTMLInputElement).selectionEnd).toBe(sharedThread.title.length);
      fireEvent.change(input, { target: { value: "  Renamed cleanup  " } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onRenameThread).toHaveBeenCalledExactlyOnceWith(sharedThread, "Renamed cleanup");
    },
  );

  it("forwards double-clicks on row padding and status but excludes row actions and modified clicks", async () => {
    const onSelectThread = vi.fn();
    const onSetThreadPin = vi.fn(async () => undefined);
    const onOpenPullRequest = vi.fn();
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: { openExternal: onOpenPullRequest },
    });
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[pullRequestThread]}
        loading={false}
        threads={[pullRequestThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={onSelectThread}
        onRenameThread={async () => undefined}
        onSetThreadPin={onSetThreadPin}
      />,
    );
    const row = screen.getByRole("button", { name: sharedThread.title });
    const card = threadCard(row);
    for (const modifier of ["metaKey", "ctrlKey", "shiftKey", "altKey"]) {
      fireEvent.doubleClick(row, { button: 0, detail: 2, [modifier]: true });
      expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull();
    }
    fireEvent.doubleClick(row, { button: 2, detail: 2 });
    for (const control of card.querySelectorAll<HTMLElement>("button, [role='button'], a")) {
      if (control !== row) {
        fireEvent.doubleClick(control, { button: 0, detail: 2 });
      }
    }
    expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull();
    expect(onSelectThread).not.toHaveBeenCalled();
    // The action's own click still performs its existing operation. A pin
    // moves the row into Created's Pinned group, so it settles a reveal.
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Pin thread" }));
    });
    expect(onSetThreadPin).toHaveBeenCalledWith(pullRequestThread, true);
    fireEvent.click(within(card).getByRole("button", { name: "Open thread actions" }));
    expect(screen.getByRole("menuitem", { name: "Rename Thread" })).toBeInTheDocument();
    pressEscape();

    for (const target of [card, within(card).getByRole("img", { name: "Unread update" })]) {
      fireEvent.doubleClick(target, { button: 0, detail: 2 });
      expect(screen.getByRole("textbox", { name: "Thread name" })).toBeInTheDocument();
      pressEscape();
    }
  });

  it.each([
    ["recents", false],
    ["directories", false],
    ["directories", true],
  ] as const)("renames roots and nested rows in %s with pinned root=%s", (browseMode, pinned) => {
    const parent = { ...sharedThread, ...(pinned ? { pinnedRank: "a0" } : {}), subthreadsCollapsed: false };
    const child = { ...sharedThread, id: "thread-child", title: "Nested worker", parentThreadId: parent.id };
    render(
      <Sidebar
        backends={backends}
        browseMode={browseMode}
        directories={directories}
        inboxThreads={[parent, child]}
        loading={false}
        threads={[parent, child]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={async () => undefined}
      />,
    );
    if (browseMode === "directories") {
      fireEvent.click(screen.getByRole("button", { name: /PwrAgent, .* to review/ }));
    }
    for (const thread of [parent, child]) {
      const row = screen.getByRole("button", {
        name: pinned && thread === parent ? `${thread.title}, pinned` : thread.title,
      });
      fireEvent.doubleClick(row, { button: 0, detail: 2 });
      expect(screen.getByRole("textbox", { name: "Thread name" })).toHaveValue(thread.title);
      pressEscape();
    }
  });

  it.each(["unavailable", "unsupported"])("does not open rename for an %s backend", (reason) => {
    render(
      <Sidebar
        backends={backends.map((backend) => ({
          ...backend,
          available: reason !== "unavailable",
          capabilities: { ...backend.capabilities, renameThread: reason !== "unsupported" },
        }))}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={async () => undefined}
      />,
    );
    fireEvent.doubleClick(screen.getByRole("button", { name: sharedThread.title }), { detail: 2 });
    expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull();
  });

  it("locks a thread with a note from the thread context menu", async () => {
    const onSetThreadLock = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadLock={onSetThreadLock}
      />
    );

    fireEvent.contextMenu(threadCard(screen.getByText("Cross-project cleanup")), { clientX: 12, clientY: 34 });
    expect(screen.queryByRole("menuitem", { name: "Unlock Thread" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Lock Thread…" }));

    const dialog = screen.getByRole("dialog", { name: "Lock Thread" });
    const note = within(dialog).getByLabelText("Note");
    expect(note).toHaveFocus();
    fireEvent.change(note, { target: { value: "Worktree handed to another agent." } });
    // Enter adds a line to the note; only ⌘Enter submits.
    fireEvent.keyDown(note, { key: "Enter" });
    expect(onSetThreadLock).not.toHaveBeenCalled();
    fireEvent.keyDown(note, { key: "Enter", metaKey: true });

    await waitFor(() => {
      expect(onSetThreadLock).toHaveBeenCalledWith(sharedThread, true, "Worktree handed to another agent.");
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Lock Thread" })).toBeNull());
  });

  it("shows a locked thread's note on its row and offers unlock and note editing", async () => {
    const onSetThreadLock = vi.fn(async () => undefined);
    const lockedThread: NavigationThreadSummary = {
      ...sharedThread,
      lock: { note: "Worktree handed to another agent.", lockedAt: 1, source: "operator" },
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[lockedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[lockedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadLock={onSetThreadLock}
      />
    );

    expect(screen.getByRole("img", { name: "Locked: Worktree handed to another agent." })).toBeInTheDocument();

    fireEvent.contextMenu(threadCard(screen.getByText("Cross-project cleanup")), { clientX: 12, clientY: 34 });
    expect(screen.queryByRole("menuitem", { name: "Lock Thread…" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit Lock Note…" }));
    const dialog = screen.getByRole("dialog", { name: "Edit Lock Note" });
    expect(within(dialog).getByLabelText("Note")).toHaveValue("Worktree handed to another agent.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onSetThreadLock).not.toHaveBeenCalled();

    fireEvent.contextMenu(threadCard(screen.getByText("Cross-project cleanup")), { clientX: 12, clientY: 34 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Unlock Thread" }));
    expect(onSetThreadLock).toHaveBeenCalledWith(lockedThread, false);
  });

  it("offers rename for ACP threads when the backend supports local renaming", () => {
    const onRenameThread = vi.fn(async () => undefined);
    const acpThread = {
      ...sharedThread,
      id: "session-1",
      source: "acp:gemini" as const,
      title: "Untitled thread",
      linkedDirectories: [],
    };
    const acpBackend: BackendSummary = {
      ...backends[0]!,
      kind: "acp:gemini",
      source: "acp",
      label: "Gemini CLI",
      executionModes: [],
      capabilities: {
        ...backends[0]!.capabilities,
        renameThread: true,
      },
    };

    render(
      <Sidebar
        backends={[...backends, acpBackend]}
        browseMode="recents"
        directories={[]}
        inboxThreads={[acpThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="acp:gemini:session-1"
        threads={[acpThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={async () => undefined}
        onRenameThread={onRenameThread}
      />
    );

    const threadRowCard = threadCard(screen.getByText("Untitled thread"));
    fireEvent.contextMenu(threadRowCard, { clientX: 12, clientY: 34 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename Thread" }));

    const input = screen.getByRole("textbox", { name: "Thread name" });
    fireEvent.change(input, { target: { value: "Gemini cleanup" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onRenameThread).toHaveBeenCalledWith(acpThread, "Gemini cleanup");
  });

  it("focuses and selects the current name when rename starts", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={async () => undefined}
      />
    );

    const threadRowCard = threadCard(screen.getByText("Cross-project cleanup"));
    fireEvent.contextMenu(threadRowCard, { clientX: 12, clientY: 34 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename Thread" }));

    const input = screen.getByRole("textbox", { name: "Thread name" }) as HTMLInputElement;

    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Cross-project cleanup".length);
  });

  it("cancels the rename on Escape and leaves focus on the row", () => {
    const onRenameThread = vi.fn(async () => undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={onRenameThread}
      />
    );

    const actions = screen.getByRole("button", { name: "Open thread actions" });
    actions.focus();
    act(() => actions.click());
    act(() => screen.getByRole("menuitem", { name: "Rename Thread" }).click());

    const input = screen.getByRole("textbox", { name: "Thread name" });
    fireEvent.change(input, { target: { value: "Not this" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByRole("textbox", { name: "Thread name" })).not.toBeInTheDocument();
    expect(onRenameThread).not.toHaveBeenCalled();
    expect(screen.getByText("Cross-project cleanup")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Cross-project cleanup", pressed: true }),
    ).toHaveFocus();
  });

  it("collapses a fully selected rename field to either end with arrow keys", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename Thread" }));

    const input = screen.getByRole("textbox", { name: "Thread name" }) as HTMLInputElement;

    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(0);

    input.select();
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(input.selectionStart).toBe("Cross-project cleanup".length);
    expect(input.selectionEnd).toBe("Cross-project cleanup".length);
  });

  it("puts the old name back when the new one is blank", () => {
    const onRenameThread = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={onRenameThread}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename Thread" }));

    const input = screen.getByRole("textbox", { name: "Thread name" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onRenameThread).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Thread name" })).not.toBeInTheDocument();
    expect(screen.getByText("Cross-project cleanup")).toBeInTheDocument();
  });

  it("archives directly from the thread context menu", async () => {
    const onArchiveThread = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={onArchiveThread}
      />
    );

    const threadRowCard = threadCard(screen.getByText("Cross-project cleanup"));
    fireEvent.contextMenu(threadRowCard, { clientX: 12, clientY: 34 });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Archive Thread" }));
    });

    expect(screen.queryByRole("dialog", { name: "Archive Thread" })).not.toBeInTheDocument();
    expect(onArchiveThread).toHaveBeenCalledWith(sharedThread);
  });

  it("copies linked directory and branch metadata from recents chips", async () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    const directoryChip = screen.getByRole("button", {
      name: "Copy path for worktree PwrAgent",
    });
    // The row's card shows the folder and copies its path; the chip only copies.
    fireEvent.mouseEnter(directoryChip);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.mouseLeave(directoryChip);

    await clickElement(directoryChip);
    const branchChip = screen.getByRole("button", {
      name: "Copy branch codex/thread-centric-ui",
    });
    // The branch shows its name; the row's card carries its Git state.
    fireEvent.focus(branchChip);
    expect(
      screen
        .queryAllByRole("tooltip")
        .some((tooltip) => tooltip.textContent?.includes("codex/thread-centric-ui"))
    ).toBe(false);
    fireEvent.blur(branchChip);
    await clickElement(branchChip);

    expect(copyText).toHaveBeenNthCalledWith(
      1,
      "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent"
    );
    expect(copyText).toHaveBeenNthCalledWith(2, "codex/thread-centric-ui");
    expect(
      screen.queryByText("Line up the desktop shell with the app server")
    ).not.toBeInTheDocument();
  });

  it("shows base branch, behind-base and branch diff metadata in the Star Map branch tooltip", async () => {
    const threadWithBase = {
      ...sharedThread,
      gitWorkingState: {
        dirtyFiles: 0,
        dirtyAdditions: 0,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 0,
        baseBranch: "releases/4.3",
        baseCommit: "1111111111111111111111111111111111111111",
        baseTipCommit: "2222222222222222222222222222222222222222",
        baseBehindCommitCount: 2,
        baseAheadCommitCount: 5,
        isBehindBase: true,
        baseDiffFiles: 8,
        baseDiffAdditions: 1204,
        baseDiffDeletions: 37,
      },
    };

    // No row card on the Star Map, so its branch chip keeps the tooltip.
    render(<ThreadMetaChips thread={threadWithBase} />);

    const branchChip = screen.getByRole("button", {
      name: "Copy branch codex/thread-centric-ui",
    });
    fireEvent.focus(branchChip);

    await waitFor(() => {
      expect(screen.getByRole("tooltip").textContent).toBe(
        [
          "codex/thread-centric-ui",
          "Base: releases/4.3",
          "Base commit: 111111111111",
          "Base tip: 222222222222",
          "Behind base: 2 commits",
          "Ahead of base: 5 commits",
          `Changes: +${(1204).toLocaleString()} -37 in 8 files`,
          "Click to copy to clipboard",
        ].join("\n"),
      );
    });
  });

  it("copies a pull request URL from the PR chip context menu", async () => {
    const copyText = vi.fn(async () => undefined);
    const onSelectThread = vi.fn();
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[pullRequestThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[pullRequestThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={onSelectThread}
      />
    );

    const prChip = screen.getByRole("button", {
      name: "Open ExampleOrg/ExampleApp#202 (ready for review · checks passing) in browser",
    });
    fireEvent.contextMenu(prChip, { clientX: 48, clientY: 64 });
    await clickElement(
      screen.getByRole("menuitem", { name: "Copy Pull Request URL" }),
    );

    expect(copyText).toHaveBeenCalledWith(
      "https://github.com/ExampleOrg/ExampleApp/pull/202",
    );
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  describe("PR watch menu items", () => {
    const ciWatch: ThreadPullRequestWatchSummary = {
      watchId: "watch-ci",
      backend: "codex",
      threadId: "thread-1",
      prKey: "github.com/exampleorg/exampleapp#202",
      prUrl: "https://github.com/ExampleOrg/ExampleApp/pull/202",
      prNumber: 202,
      headSha: "9f2c41a0000000000000000000000000000000000",
      notifyOn: ["success", "failure"],
      createdAt: 1,
      failureHandledByAutoFix: false,
      kind: "checks",
      baseline: { outcome: "failure", observedAt: 1, runAttempt: 2 },
    };
    const terminalWatch: ThreadPullRequestWatchSummary = {
      ...ciWatch,
      watchId: "watch-merge",
      notifyOn: ["merged", "closed"],
      createdAt: 2,
      kind: "terminal",
      baseline: undefined,
    };

    function renderWithWatches(
      watches: ThreadPullRequestWatchSummary[],
      thread: NavigationThreadSummary = pullRequestThread,
    ) {
      const stop = vi.fn(async () => undefined);
      const askAgentToWatchCi = vi.fn();
      const watchCi = vi.fn(async () => undefined);
      render(
        <ThreadPrWatchIndicatorsContext.Provider value={{
          byThreadKey: summarizeThreadPrWatches(watches),
          stop,
          watchCi,
          askAgentToWatchCi,
        }}>
          <Sidebar
            backends={backends}
            browseMode="recents"
            directories={directories}
            inboxThreads={[thread]}
            loading={false}
            creatingThread={undefined}
            selectedItemKey="codex:thread-1"
            threads={[thread]}
            onBrowseModeChange={() => undefined}
            onCreateThread={async () => undefined}
            onDetachPullRequest={async () => undefined}
            onOpenLaunchpad={async () => undefined}
            onSelectThread={() => undefined}
          />
        </ThreadPrWatchIndicatorsContext.Provider>,
      );
      const chip = screen.getByRole("button", { name: /^Open ExampleOrg\/ExampleApp#202 / });
      fireEvent.contextMenu(chip, { clientX: 48, clientY: 64 });
      return { chip, stop, askAgentToWatchCi, watchCi };
    }

    it("lists the stops between copying and detaching, and stops the chosen watch", async () => {
      const { chip, stop } = renderWithWatches([ciWatch, terminalWatch]);
      expect(chip).toHaveAccessibleName(
        "Open ExampleOrg/ExampleApp#202 (ready for review · checks passing) in browser, waiting for CI",
      );
      expect(chip.querySelector(".pr-chip__watch")).not.toBeNull();
      const labels = within(screen.getByRole("menu"))
        .getAllByRole("menuitem")
        .map(menuItemLabel);
      const copy = labels.indexOf("Copy Pull Request URL");
      expect(labels.slice(copy, copy + 4)).toEqual([
        "Copy Pull Request URL",
        "Stop Waiting for CIattempt 2",
        "Stop Watching for Merge",
        "Detach Pull Request",
      ]);
      expect(labels).not.toContain("Ask Agent to Watch CI");
      expect(labels).not.toContain("Watch CI");

      await clickElement(screen.getByRole("menuitem", { name: /^Stop Waiting for CI/ }));
      expect(stop).toHaveBeenCalledWith(ciWatch, expect.objectContaining({ id: "thread-1" }));
      expect(screen.queryByRole("menu")).toBeNull();
    });

    it("offers Watch CI before Ask Agent to Watch CI on the primary workspace's open PR", async () => {
      const thread = { ...pullRequestThread, primaryGitRepository: "github.com/exampleorg/exampleapp" };
      const { watchCi, askAgentToWatchCi } = renderWithWatches([terminalWatch], thread);
      const labels = within(screen.getByRole("menu"))
        .getAllByRole("menuitem")
        .map(menuItemLabel);
      const watch = labels.indexOf("Watch CI");
      expect(labels.slice(watch, watch + 2)).toEqual(["Watch CI", "Ask Agent to Watch CI"]);
      await clickElement(screen.getByRole("menuitem", { name: "Watch CI" }));
      expect(watchCi).toHaveBeenCalledWith(
        expect.objectContaining({ id: "thread-1" }),
        expect.objectContaining({ number: 202 }),
      );
      expect(askAgentToWatchCi).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu")).toBeNull();
    });

    it("offers Ask Agent to Watch CI on an open PR with no CI watch", async () => {
      const { askAgentToWatchCi } = renderWithWatches([terminalWatch]);
      expect(screen.queryByRole("menuitem", { name: /^Stop Waiting for CI/ })).toBeNull();
      // Not on the thread's primary repository: main would not watch it.
      expect(screen.queryByRole("menuitem", { name: "Watch CI" })).toBeNull();
      await clickElement(screen.getByRole("menuitem", { name: "Ask Agent to Watch CI" }));
      expect(askAgentToWatchCi).toHaveBeenCalledWith(
        expect.objectContaining({ id: "thread-1" }),
        expect.objectContaining({ number: 202 }),
      );
      expect(screen.queryByRole("menu")).toBeNull();
    });

    it("shows no watch items for an older peer's thread", () => {
      renderWithWatches([ciWatch], {
        ...pullRequestThread,
        federation: {
          ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
          instanceLabel: "Laptop",
          peerStatus: "connected",
          capabilities: [],
        },
      } as NavigationThreadSummary);
      const labels = within(screen.getByRole("menu")).getAllByRole("menuitem").map(menuItemLabel);
      expect(labels).toContain("Copy Pull Request URL");
      expect(labels.filter((label) => /Watch|Waiting/.test(label))).toEqual([]);
    });

    const peerThread = (capabilities: FederationCapability[]): NavigationThreadSummary => ({
      ...pullRequestThread,
      primaryGitRepository: "github.com/exampleorg/exampleapp",
      // The owner's marks, not this instance's list, draw a peer row's eye.
      prCiWatches: [{
        prKey: ciWatch.prKey, watchId: "peer-ci", notifyOn: ["success", "failure"], createdAt: 1, runAttempt: 3,
      }],
      federation: {
        ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
        instanceLabel: "Laptop",
        peerStatus: "connected",
        capabilities,
      },
    });

    it("draws a peer row's eye from its owner's marks and stops the watch there", async () => {
      const thread = peerThread(["thread_navigation", "turn_control", "thread_pr_watch_control_v1"]);
      // A local watch with the same thread id must not reach the peer's row.
      const { chip, stop } = renderWithWatches([terminalWatch], thread);
      expect(chip).toHaveAccessibleName(
        "Open ExampleOrg/ExampleApp#202 (ready for review · checks passing) in browser, waiting for CI",
      );
      expect(chip.querySelector(".pr-chip__watch")).not.toBeNull();
      const labels = within(screen.getByRole("menu")).getAllByRole("menuitem").map(menuItemLabel);
      expect(labels).toContain("Stop Waiting for CIattempt 3");
      expect(labels).not.toContain("Stop Watching for Merge");
      expect(labels).not.toContain("Watch CI");
      await clickElement(screen.getByRole("menuitem", { name: /^Stop Waiting for CI/ }));
      expect(stop).toHaveBeenCalledWith(
        { backend: "codex", threadId: "thread-1", watchId: "peer-ci" },
        expect.objectContaining({ federation: thread.federation }),
      );
    });

    it("draws the eye but offers no stop when the peer grants no turn control", () => {
      const { chip } = renderWithWatches([], peerThread(["thread_navigation", "thread_pr_watch_control_v1"]));
      expect(chip.querySelector(".pr-chip__watch")).not.toBeNull();
      const labels = within(screen.getByRole("menu")).getAllByRole("menuitem").map(menuItemLabel);
      expect(labels.filter((label) => /Watch|Waiting/.test(label))).toEqual([]);
    });
  });

  it("shows compact runtime identity chips that copy full values", async () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        runtimeIdentity={{
          branch: "codex/fix-thread-naming-ephemeral",
          cwd: "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/pwragent-fix-thread-naming-moioth2352",
        }}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    expect(screen.getByText(".worktrees/pwragent-fix-t...ng-moioth2352")).toBeInTheDocument();
    expect(screen.getByText("codex/fix-thread-naming-ephemeral")).toBeInTheDocument();

    const cwdButton = screen.getByRole("button", { name: /^Copy working directory: / });
    fireEvent.mouseEnter(cwdButton);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/pwragent-fix-thread-naming-moioth2352\nClick to copy to clipboard"
    );
    fireEvent.mouseLeave(cwdButton);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    const branchButton = within(screen.getByLabelText("Runtime identity")).getByRole(
      "button",
      { name: /^Copy branch name: / }
    );
    fireEvent.mouseEnter(branchButton);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "codex/fix-thread-naming-ephemeral\nClick to copy to clipboard"
    );
    fireEvent.mouseLeave(branchButton);

    await clickElement(cwdButton);
    await clickElement(branchButton);

    expect(copyText).toHaveBeenNthCalledWith(
      1,
      "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/pwragent-fix-thread-naming-moioth2352"
    );
    expect(copyText).toHaveBeenNthCalledWith(2, "codex/fix-thread-naming-ephemeral");
    expect(await screen.findAllByText("PwrAgent")).not.toHaveLength(0);
  });

  it("labels detached HEAD and copies the full commit SHA", async () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        runtimeIdentity={{
          commitSha: "ab12cd3344556677889900aabbccddeeff001122",
          cwd: "/Users/fixture-user/.codex/worktrees/5d4b/PwrAgent",
          detachedHead: true,
        }}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    expect(screen.getByText("HEAD")).toBeInTheDocument();
    await clickElement(screen.getByRole("button", { name: /^Copy commit SHA: / }));
    expect(copyText).toHaveBeenCalledWith("ab12cd3344556677889900aabbccddeeff001122");
  });

  it("leaves branch drift to the open thread instead of the row", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[
          {
            ...sharedThread,
            observedGitBranch: "main",
          },
        ]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[
          {
            ...sharedThread,
            observedGitBranch: "main",
          },
        ]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    // The row keeps the recorded branch; ThreadWarnings names the drift.
    expect(screen.queryByText("now main")).not.toBeInTheDocument();
    expect(screen.getAllByText("codex/thread-centric-ui").length).toBeGreaterThan(0);
  });

  it("opens a new-thread draft from the masthead action", async () => {
    const onCreateThread = vi.fn(async () => undefined);

    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={onCreateThread}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "New thread" }));

    expect(onCreateThread).toHaveBeenCalledTimes(1);
  });
});

/**
 * Directory pinning (plan 2026-05-09-002 Unit O). Mirrors the
 * thread-pin sidebar tests above but on the directory rail of the
 * Directories lens. Covers: drag-pin via divider, drag-reorder
 * among pinned directories, context-menu pin/unpin toggle, and
 * workspace/unlinked exclusion (only `kind: "directory"` entries
 * carry pin affordances).
 */
describe("Sidebar directory pinning", () => {
  /**
   * Lay the Directories lens out as it reads mid-drag: one 30px header per
   * project, the divider where the pins end. jsdom has no layout, and the
   * folder drag hit-tests rectangles.
   */
  function layoutDirectoryHeaders(rows: Array<[RegExp, number]>, dividerTop?: number): void {
    mockElementRect(document.querySelector(".directory-list")!, 0, 600);
    for (const [label, top] of rows) {
      mockElementRect(getDirectorySummary(label).closest(".directory-row")!, top, 30);
    }
    if (dividerTop !== undefined) {
      mockElementRect(screen.getByRole("separator", { name: "Unpinned directories" }), dividerTop, 20);
    }
  }

  function directoryHeader(label: RegExp): HTMLElement {
    return getDirectorySummary(label).closest<HTMLElement>(".directory-row__header")!;
  }

  const projectADirectory: NavigationDirectorySummary = {
    key: "directory:/Users/fixture-user/pwrdrvr/ProjectA",
    kind: "directory",
    label: "ProjectA",
    path: "/Users/fixture-user/pwrdrvr/ProjectA",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 1000,
  };

  const projectBDirectory: NavigationDirectorySummary = {
    key: "directory:/Users/fixture-user/pwrdrvr/ProjectB",
    kind: "directory",
    label: "ProjectB",
    path: "/Users/fixture-user/pwrdrvr/ProjectB",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 2000,
  };

  const workspaceDirectory: NavigationDirectorySummary = {
    key: "workspace:/Users/fixture-user/code",
    kind: "workspace",
    label: "Workspace",
    path: "/Users/fixture-user/code",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 500,
  };

  const unlinkedDirectory: NavigationDirectorySummary = {
    key: "unlinked",
    kind: "unlinked",
    label: "No linked directory",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 300,
  };

  /**
   * The directory row exposes two buttons per row: the summary (with
   * `aria-expanded`) and the launchpad button (with the longer
   * `Open new thread launchpad for X` aria-label). Both match a
   * `/ProjectA/i` name regex, so we filter to the summary by
   * `aria-expanded`.
   */
  function getDirectorySummary(label: RegExp): HTMLElement {
    const matches = screen.getAllByRole("button", { name: label });
    const summary = matches.find((button) =>
      button.hasAttribute("aria-expanded"),
    );
    if (!summary) {
      throw new Error(
        `Could not find directory summary button matching ${label}`,
      );
    }
    return summary;
  }

  function renderSidebar(
    directoriesArg: NavigationDirectorySummary[],
    initialOverrides: {
      threads?: NavigationThreadSummary[];
      onSetDirectoryPin?: (
        directory: NavigationDirectoryView,
        pinned: boolean,
      ) => Promise<void>;
      onReorderDirectoryPins?: (directoryKeys: string[]) => Promise<void>;
      onRemoveDirectory?: (directory: NavigationDirectoryView) => void;
      onOpenForgePermissions?: (repository: string) => void;
      onOpenLaunchpad?: (
        directory: NavigationDirectoryView,
      ) => Promise<void>;
      onCreateThreadOnFederationTarget?: (
        instanceId: string,
        directory?: FederationProjectDirectory,
      ) => Promise<void>;
      newThreadFederationTargets?: readonly FederationThreadTarget[];
      onSetProjectForgeAutomation?: ComponentProps<typeof Sidebar>["onSetProjectForgeAutomation"];
      onListProjectHeldWakeups?: ComponentProps<typeof Sidebar>["onListProjectHeldWakeups"];
      onResolveProjectHeldWakeups?: ComponentProps<typeof Sidebar>["onResolveProjectHeldWakeups"];
      federationOwnerForgeAutomation?: boolean;
      peerForgeAutomationInstanceIds?: ReadonlySet<string>;
      checkFederationTargetProject?: CheckFederationTargetProject;
      platform?: string;
      onRevealPath?: (path: string) => void;
      projectIndex?: boolean;
      wrapper?: (props: { children: ReactNode }) => ReactNode;
    } = {},
  ): { rerender: (next: typeof initialOverrides) => void } {
    const element = (overrides: typeof initialOverrides) => (
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={directoriesArg}
        onSetProjectForgeAutomation={overrides.onSetProjectForgeAutomation}
        onListProjectHeldWakeups={overrides.onListProjectHeldWakeups}
        onResolveProjectHeldWakeups={overrides.onResolveProjectHeldWakeups}
        federationOwnerForgeAutomation={overrides.federationOwnerForgeAutomation}
        peerForgeAutomationInstanceIds={overrides.peerForgeAutomationInstanceIds}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={overrides.threads ?? []}
        newThreadFederationTargets={overrides.newThreadFederationTargets}
        checkFederationTargetProject={overrides.checkFederationTargetProject}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onCreateThreadOnFederationTarget={
          overrides.onCreateThreadOnFederationTarget
        }
        onOpenLaunchpad={overrides.onOpenLaunchpad ?? (async () => undefined)}
        onSelectThread={() => undefined}
        onSetDirectoryPin={overrides.onSetDirectoryPin}
        onReorderDirectoryPins={overrides.onReorderDirectoryPins}
        onRemoveDirectory={overrides.onRemoveDirectory}
        onOpenForgePermissions={overrides.onOpenForgePermissions}
        platform={overrides.platform}
        onRevealPath={overrides.onRevealPath}
        onProjectIndexHiddenChange={overrides.projectIndex ? () => undefined : undefined}
        onProjectIndexWidthChange={overrides.projectIndex ? () => undefined : undefined}
      />
    );
    const result = render(
      element(initialOverrides),
      initialOverrides.wrapper ? { wrapper: initialOverrides.wrapper } : undefined,
    );
    return { rerender: (next) => result.rerender(element(next)) };
  }

  /**
   * A sub-thread launchpad as the renderer's launchpad merge synthesizes it:
   * a `kind: "directory"` summary keyed `subthread:...` with no threads. It must
   * never surface in the Directories lens.
   */
  const subthreadLaunchpadDirectory: NavigationDirectorySummary = {
    key: "subthread:codex:thread-parent:same-worktree",
    kind: "directory",
    label: "media-service",
    path: "/Users/fixture-user/pwrdrvr/media-service",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 4000,
  };

  /** Base launchpad draft for the orange "has-draft" marker tests. */
  const projectBLaunchpad = {
    directoryKey: projectBDirectory.key,
    directoryKind: "directory" as const,
    directoryLabel: "ProjectB",
    directoryPath: projectBDirectory.path,
    workMode: "local" as const,
    backend: "codex" as const,
    executionMode: "default" as const,
    prompt: "",
    createdAt: 1,
    updatedAt: 2,
  };

  function getLaunchpadButton(label: string): HTMLElement {
    return screen.getByRole("button", {
      name: `Open new thread launchpad for ${label}`,
    });
  }

  it("marks a directory as having a draft when a message is composed", () => {
    renderSidebar(
      [
        {
          ...projectBDirectory,
          launchpad: { ...projectBLaunchpad, prompt: "Half-written message" },
        },
      ],
      { onSetDirectoryPin: async () => undefined },
    );

    expect(getLaunchpadButton("ProjectB")).toHaveClass("has-draft");
  });

  it("does not mark a directory as having a draft when only its settings were touched", () => {
    renderSidebar(
      [
        {
          ...projectBDirectory,
          launchpad: {
            ...projectBLaunchpad,
            executionMode: "full-access" as const,
            prompt: "",
            settingsTouchedAt: 2_000,
          },
        },
      ],
      { onSetDirectoryPin: async () => undefined },
    );

    // Picking a model / reasoning level / access mode for a project is a sticky
    // preference we keep, not an unsent draft. The orange marker means "you
    // composed something here" — it must stay off.
    expect(getLaunchpadButton("ProjectB")).not.toHaveClass("has-draft");
  });

  it("does not render a sub-thread launchpad as a directory row", () => {
    renderSidebar([projectADirectory, subthreadLaunchpadDirectory], {
      onSetDirectoryPin: async () => undefined,
      onRemoveDirectory: () => undefined,
    });

    expect(getDirectorySummary(/ProjectA/i)).toBeInTheDocument();
    // The open sub-thread composer's transient row must not appear as a project
    // directory — it would duplicate its parent's real directory and, having no
    // threads, would be offered "Remove Directory".
    expect(
      screen.queryByRole("button", { name: /media-service/i }),
    ).not.toBeInTheDocument();
  });

  it("falls back to the empty state when only sub-thread launchpads exist", () => {
    renderSidebar([subthreadLaunchpadDirectory], {
      onSetDirectoryPin: async () => undefined,
      onRemoveDirectory: () => undefined,
    });

    expect(screen.getByText("No directory-linked threads.")).toBeInTheDocument();
  });

  it("offers Remove Directory on an empty directory row", async () => {
    const onRemoveDirectory = vi.fn();

    renderSidebar([projectBDirectory], {
      onSetDirectoryPin: async () => undefined,
      onRemoveDirectory,
    });

    fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));

    const removeItem = await screen.findByRole("menuitem", {
      name: "Remove Directory",
    });
    await clickElement(removeItem);

    expect(onRemoveDirectory).toHaveBeenCalledWith(expect.objectContaining({ key: projectBDirectory.key }));
    expect(
      screen.queryByRole("menuitem", { name: "Remove Directory" }),
    ).not.toBeInTheDocument();
  });

  it("does not offer Remove Directory on a directory that still has threads", async () => {
    const populated: NavigationDirectorySummary = {
      ...projectBDirectory,
      threadKeys: ["codex:thread-1"],
    };

    renderSidebar([populated], {
      onSetDirectoryPin: async () => undefined,
      onRemoveDirectory: vi.fn(),
      threads: [{ ...sharedThread, linkedDirectories: [] }],
    });

    fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));

    // The pin item proves the menu opened; Remove must be absent because
    // removing the row would strand the threads that live in it.
    expect(
      await screen.findByRole("menuitem", { name: "Pin Directory" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Remove Directory" }),
    ).not.toBeInTheDocument();
  });

  it("does not offer Remove Directory on a workspace row", async () => {
    renderSidebar([workspaceDirectory], {
      onSetDirectoryPin: async () => undefined,
      onRemoveDirectory: vi.fn(),
    });

    fireEvent.contextMenu(getDirectorySummary(/Scratch/i));

    expect(
      await screen.findByRole("menuitem", { name: "Pin Directory" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Remove Directory" }),
    ).not.toBeInTheDocument();
  });

  it("renders pinned directories above the divider and unpinned below", () => {
    const pinned: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };

    renderSidebar([pinned, projectBDirectory], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });

    const divider = screen.getByRole("separator", {
      name: "Unpinned directories",
    });
    const pinnedSummary = getDirectorySummary(/ProjectA/i);
    const unpinnedSummary = getDirectorySummary(/ProjectB/i);

    // Pinned directory renders before the divider; unpinned after.
    expect(
      pinnedSummary.compareDocumentPosition(divider) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      divider.compareDocumentPosition(unpinnedSummary) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("pins an unpinned directory when it is dropped on the pinned divider", async () => {
    const onSetDirectoryPin = vi.fn(async () => undefined);
    const onReorderDirectoryPins = vi.fn(async () => undefined);
    const pinned: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };

    renderSidebar([pinned, projectBDirectory], {
      onSetDirectoryPin,
      onReorderDirectoryPins,
    });

    layoutDirectoryHeaders([[/ProjectA/i, 0], [/ProjectB/i, 50]], 30);

    startThreadPinPointerDrag(directoryHeader(/ProjectB/i), { x: 50, y: 60 });
    moveThreadPinPointer({ x: 50, y: 40 });
    // Over the divider, an unpinned folder joins the pins at their end.
    await waitFor(() => expect(getDirectorySummary(/ProjectA/i).closest(".directory-row"))
      .toHaveClass("is-drop-target-after"));
    expect(document.querySelector(".thread-row__drop-label")).toHaveTextContent("Pin");
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 40 });
    });

    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: projectBDirectory.key }), true);
    await waitFor(() => expect(onReorderDirectoryPins).toHaveBeenCalledWith([], {
      key: projectBDirectory.key, anchorKey: projectADirectory.key, placement: "after",
    }));
  });

  it("reorders pinned directories when one is dropped on another pinned directory", async () => {
    const onReorderDirectoryPins = vi.fn(async () => undefined);
    const pinnedA: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };
    const pinnedB: NavigationDirectorySummary = {
      ...projectBDirectory,
      pinnedRank: "2048",
    };

    renderSidebar([pinnedA, pinnedB], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins,
    });

    layoutDirectoryHeaders([[/ProjectA/i, 0], [/ProjectB/i, 30]], 60);

    startThreadPinPointerDrag(directoryHeader(/ProjectB/i), { x: 50, y: 40 });
    moveThreadPinPointer({ x: 50, y: 5 });
    await waitFor(() => expect(getDirectorySummary(/ProjectA/i).closest(".directory-row"))
      .toHaveClass("is-drop-target-before"));
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 5 });
    });

    expect(onReorderDirectoryPins).toHaveBeenCalledWith([
      pinnedB.key,
      pinnedA.key,
    ], { key: pinnedB.key, anchorKey: pinnedA.key, placement: "before" });
  });

  it("drops a folder drop's release-click suppression when the list unmounts", async () => {
    const pinnedA: NavigationDirectorySummary = { ...projectADirectory, pinnedRank: "1024" };
    const pinnedB: NavigationDirectorySummary = { ...projectBDirectory, pinnedRank: "2048" };
    renderSidebar([pinnedA, pinnedB], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });
    layoutDirectoryHeaders([[/ProjectA/i, 0], [/ProjectB/i, 30]], 60);
    const list = document.querySelector<HTMLElement>(".directory-list")!;

    startThreadPinPointerDrag(directoryHeader(/ProjectB/i), { x: 50, y: 40 });
    moveThreadPinPointer({ x: 50, y: 5 });
    await waitFor(() => expect(getDirectorySummary(/ProjectA/i).closest(".directory-row"))
      .toHaveClass("is-drop-target-before"));
    // Fake only the release timer, so it cannot expire before the unmount.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        releaseThreadPinPointer({ x: 50, y: 5 });
      });
      cleanup();

      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      list.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds the lens to project headers while a folder is held, then restores it", async () => {
    const pinnedA: NavigationDirectorySummary = { ...projectADirectory, pinnedRank: "1024" };
    renderSidebar([pinnedA, projectBDirectory], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });
    layoutDirectoryHeaders([[/ProjectA/i, 0], [/ProjectB/i, 50]], 30);
    const list = document.querySelector(".directory-list")!;
    const sectionA = getDirectorySummary(/ProjectA/i).closest(".directory-row")!;

    startThreadPinPointerDrag(directoryHeader(/ProjectA/i), { x: 50, y: 10 });
    // Under the 4px lift a press is still a click.
    moveThreadPinPointer({ x: 52, y: 11 });
    expect(list).not.toHaveClass("is-folding-directories");
    moveThreadPinPointer({ x: 50, y: 20 });
    expect(list).toHaveClass("is-folding-directories");
    expect(sectionA).toHaveClass("is-pointer-dragging");
    expect(document.querySelector(".thread-row--drag-image")).not.toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(list).not.toHaveClass("is-folding-directories");
    expect(sectionA).not.toHaveClass("is-pointer-dragging");
    expect(document.querySelector(".thread-row--drag-image")).toBeNull();
    releaseThreadPinPointer({ x: 50, y: 20 });
  });

  it("unpins a pinned directory dropped below the divider", async () => {
    const onSetDirectoryPin = vi.fn(async () => undefined);
    const onReorderDirectoryPins = vi.fn(async () => undefined);
    const pinnedA: NavigationDirectorySummary = { ...projectADirectory, pinnedRank: "1024" };
    renderSidebar([pinnedA, projectBDirectory], { onSetDirectoryPin, onReorderDirectoryPins });
    layoutDirectoryHeaders([[/ProjectA/i, 0], [/ProjectB/i, 50]], 30);
    const divider = screen.getByRole("separator", { name: "Unpinned directories" });

    startThreadPinPointerDrag(directoryHeader(/ProjectA/i), { x: 50, y: 10 });
    moveThreadPinPointer({ x: 50, y: 70 });
    await waitFor(() => expect(divider).toHaveClass("is-drop-target"));
    expect(document.querySelector(".thread-row__drop-label")).toHaveTextContent("Unpin");
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 70 });
    });

    expect(divider).not.toHaveClass("is-drop-target");
    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: projectADirectory.key }), false);
    expect(onReorderDirectoryPins).not.toHaveBeenCalled();
  });

  it("offers a ghost Pin slot to a held folder while nothing is pinned", async () => {
    const onSetDirectoryPin = vi.fn(async () => undefined);
    const onReorderDirectoryPins = vi.fn(async () => undefined);
    renderSidebar([projectADirectory, projectBDirectory], { onSetDirectoryPin, onReorderDirectoryPins });
    layoutDirectoryHeaders([[/ProjectA/i, 40], [/ProjectB/i, 70]]);
    const list = document.querySelector(".directory-list")!;
    expect(directoryHeader(/ProjectB/i)).toHaveClass("is-draggable");
    expect(list.querySelector(".directories-pin-slot")).toBeNull();

    startThreadPinPointerDrag(directoryHeader(/ProjectB/i), { x: 50, y: 80 });
    moveThreadPinPointer({ x: 50, y: 74 });
    const slot = list.querySelector<HTMLElement>(".directories-pin-slot")!;
    expect(slot).toHaveTextContent("Pin");
    mockElementRect(slot, 0, 34);
    // Over a project header there is nothing to drop on.
    moveThreadPinPointer({ x: 50, y: 50 });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(slot).not.toHaveClass("is-drop-target");
    moveThreadPinPointer({ x: 50, y: 12 });
    await waitFor(() => expect(slot).toHaveClass("is-drop-target"));
    expect(document.querySelector(".thread-row__drop-label")).toHaveTextContent("Pin");
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 12 });
    });

    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: projectBDirectory.key }), true);
    expect(onReorderDirectoryPins).not.toHaveBeenCalled();
    expect(list.querySelector(".directories-pin-slot")).toBeNull();
  });

  it.each([46, 58, 86])("hits the Pin slot before layout can clear a %ipx dock reserve", async (reserve) => {
    const onSetDirectoryPin = vi.fn(async () => undefined);
    renderSidebar([projectADirectory, projectBDirectory], {
      onSetDirectoryPin, onReorderDirectoryPins: async () => undefined,
    });
    layoutDirectoryHeaders([[/ProjectA/i, 40], [/ProjectB/i, 70]]);
    const region = document.querySelector<HTMLElement>(".sidebar__scroll-region")!;
    region.classList.add(TOP_DOCK_CLASS);
    region.style.setProperty(DOCK_RESERVE_PROPERTY, `${reserve}px`);

    startThreadPinPointerDrag(directoryHeader(/ProjectB/i), { x: 50, y: 80 });
    moveThreadPinPointer({ x: 50, y: 12 });
    const slot = region.querySelector<HTMLElement>(".directories-pin-slot")!;
    // CSS puts the slot below the sticky inset. Keep the pointer stationary
    // from lift through drop so a later move cannot repair stale feedback.
    vi.spyOn(slot, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(0, 2 + topDockReserve(slot), 300, 34));
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(slot).toHaveClass("is-drop-target");
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 12 });
    });
    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: projectBDirectory.key }), true);
  });

  it("keeps the directory launchpad button a single click and puts machines behind the chevron", async () => {
    const onOpenLaunchpad = vi.fn(async () => undefined);
    const onCreateThreadOnFederationTarget = vi.fn(async () => undefined);
    const project = {
      ...projectADirectory,
      repositoryKey: "github.com/fixture-fork/project-a",
      repositoryKeys: ["github.com/fixture-fork/project-a", "github.com/fixture-upstream/project-a"],
    };

    renderSidebar([project], {
      onOpenLaunchpad,
      onCreateThreadOnFederationTarget,
      newThreadFederationTargets: [
        {
          availability: "available",
          instanceId: "studio-work",
          label: "Studio Mac / work",
        },
      ],
    });

    // The icon itself keeps its existing one-click meaning.
    await clickElement(
      screen.getByRole("button", {
        name: "Open new thread launchpad for ProjectA",
      }),
    );
    expect(onOpenLaunchpad).toHaveBeenCalledTimes(1);
    expect(onCreateThreadOnFederationTarget).not.toHaveBeenCalled();

    const chevron = screen.getByRole("button", {
      name: "Start a new thread in ProjectA on another machine",
    });
    // The group hover treatment is gated on this modifier, so that it never
    // applies to a lone launchpad button.
    expect(chevron.parentElement).toHaveClass(
      "directory-row__launchpad-cluster--split",
    );
    expect(chevron).toHaveAttribute("aria-expanded", "false");
    await clickElement(chevron);
    expect(chevron).toHaveAttribute("aria-expanded", "true");
    await clickElement(
      await screen.findByRole("menuitem", { name: "Studio Mac / work" }),
    );
    expect(chevron).toHaveAttribute("aria-expanded", "false");

    // The machine opens this row's project, not its own Workspaces.
    expect(onCreateThreadOnFederationTarget).toHaveBeenCalledWith("studio-work", {
      kind: "directory",
      label: "ProjectA",
      path: "/Users/fixture-user/pwrdrvr/ProjectA",
      repositoryKey: project.repositoryKey,
      repositoryKeys: project.repositoryKeys,
    });
    // Opening a remote launchpad is not also a local launchpad open.
    expect(onOpenLaunchpad).toHaveBeenCalledTimes(1);
  });

  it("walks the machine menu from the keyboard and returns focus to the chevron", () => {
    renderSidebar([projectADirectory], {
      onCreateThreadOnFederationTarget: async () => undefined,
      newThreadFederationTargets: [
        {
          availability: "available",
          instanceId: "studio-work",
          label: "Studio Mac / work",
        },
        {
          availability: "available",
          instanceId: "laptop-home",
          label: "Laptop / home",
        },
      ],
    });

    const chevron = screen.getByRole("button", {
      name: "Start a new thread in ProjectA on another machine",
    });
    chevron.focus();
    act(() => chevron.click());
    const menu = screen.getByRole("menu", {
      name: "Start a new thread in ProjectA on another machine",
    });
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveFocus();
    pressKey("ArrowDown");
    expect(items[1]).toHaveFocus();
    pressKey("ArrowDown");
    expect(items[0]).toHaveFocus();

    expect(pressEscape().defaultPrevented).toBe(true);
    expect(menu).not.toBeInTheDocument();
    expect(chevron).toHaveFocus();
    expect(chevron).toHaveAttribute("aria-expanded", "false");
  });

  it("opens a directory's context menu on its first item and returns focus to the row", () => {
    renderSidebar([projectBDirectory], {
      onSetDirectoryPin: async () => undefined,
      onRemoveDirectory: () => undefined,
    });

    // Shift+F10 or the context-menu key fires `contextmenu` on the focused row.
    const summary = getDirectorySummary(/ProjectB/i);
    summary.focus();
    fireEvent.contextMenu(summary);
    const pin = screen.getByRole("menuitem", { name: "Pin Directory" });
    const remove = screen.getByRole("menuitem", { name: "Remove Directory" });
    expect(pin).toHaveFocus();
    pressKey("End");
    expect(remove).toHaveFocus();
    pressKey("Home");
    expect(pin).toHaveFocus();

    pressEscape();
    expect(pin).not.toBeInTheDocument();
    expect(summary).toHaveFocus();
  });

  // What main hands the renderer for a project only a peer has checked out,
  // when the owner sent no repository identity (`remoteDirectoryPlaceholder`).
  const remoteOnlyDirectory: NavigationDirectorySummary = {
    key: "unconfigured-directory:projecta",
    kind: "directory",
    label: "ProjectA",
    localAvailability: "unconfigured",
    threadKeys: [],
    needsAttentionCount: 0,
  };

  it("offers the machines that have a project this instance cannot host", async () => {
    const onOpenLaunchpad = vi.fn(async () => undefined);
    const onCreateThreadOnFederationTarget = vi.fn(async () => undefined);
    const checkFederationTargetProject = vi.fn(
      async (instanceId: string) => instanceId === "studio-work",
    );
    renderSidebar([remoteOnlyDirectory], {
      onOpenLaunchpad,
      onCreateThreadOnFederationTarget,
      checkFederationTargetProject,
      newThreadFederationTargets: [
        {
          availability: "available",
          instanceId: "studio-work",
          label: "Studio Mac / work",
        },
        {
          availability: "available",
          instanceId: "laptop-home",
          label: "Laptop / home",
        },
      ],
    });

    // Nothing here can open a local launchpad: there is no checkout.
    expect(
      screen.queryByRole("button", {
        name: "Open new thread launchpad for ProjectA",
      }),
    ).not.toBeInTheDocument();

    // One "+" whose only job is the machine menu, so it is not a split pair.
    const start = screen.getByRole("button", {
      name: "Start a new thread in ProjectA on another machine",
    });
    expect(start).toHaveAttribute("aria-haspopup", "menu");
    expect(start).toHaveClass("directory-row__launchpad-button");
    expect(start.parentElement).not.toHaveClass(
      "directory-row__launchpad-cluster--split",
    );
    const header = directoryHeader(/ProjectA/i);
    expect(header).toHaveClass("directory-row__header--with-launchpad");
    expect(header).not.toHaveClass("directory-row__header--split");

    await clickElement(start);
    expect(start).toHaveAttribute("aria-expanded", "true");
    // The menu asks each machine whether it has the project, by name.
    expect(checkFederationTargetProject).toHaveBeenCalledWith("laptop-home", {
      kind: "directory",
      label: "ProjectA",
    });
    const laptop = await screen.findByRole("menuitem", { name: /Laptop \/ home/ });
    await waitFor(() => expect(laptop).toHaveAttribute("aria-disabled", "true"));
    await clickElement(
      screen.getByRole("menuitem", { name: /Studio Mac \/ work/ }),
    );

    expect(onCreateThreadOnFederationTarget).toHaveBeenCalledWith("studio-work", {
      kind: "directory",
      label: "ProjectA",
    });
    expect(onOpenLaunchpad).not.toHaveBeenCalled();
  });

  it("matches a remote-only project by its repository, not its folder name", async () => {
    // Main's placeholder now carries the owner's origin. Each machine below
    // has a checkout named ProjectA; only one is the same repository.
    const placeholder: NavigationDirectorySummary = {
      ...remoteOnlyDirectory,
      repositoryKey: "github.com/fixture-org/projecta",
      repositoryKeys: ["github.com/fixture-org/projecta"],
    };
    const checkout = (instanceId: string, repositoryKey: string): NavigationDirectorySummary => ({
      key: `directory:/${instanceId}/ProjectA`, kind: "directory", label: "ProjectA",
      path: `/${instanceId}/ProjectA`, repositoryKey, threadKeys: [], needsAttentionCount: 0,
    });
    const peerDirectories: Record<string, NavigationDirectorySummary[]> = {
      "studio-work": [checkout("studio-work", "github.com/fixture-other/projecta")],
      "laptop-home": [checkout("laptop-home", "github.com/fixture-org/projecta")],
    };
    // The real matcher the window's check runs against each peer's index.
    const checkFederationTargetProject = vi.fn<CheckFederationTargetProject>(
      async (instanceId, directory) =>
        Boolean(findPeerCounterpartDirectory(directory, peerDirectories[instanceId] ?? [])),
    );
    const onCreateThreadOnFederationTarget = vi.fn(async () => undefined);
    renderSidebar([placeholder], {
      onCreateThreadOnFederationTarget,
      checkFederationTargetProject,
      newThreadFederationTargets: [
        { availability: "available", instanceId: "studio-work", label: "Studio Mac / work" },
        { availability: "available", instanceId: "laptop-home", label: "Laptop / home" },
      ],
    });

    await clickElement(screen.getByRole("button", {
      name: "Start a new thread in ProjectA on another machine",
    }));
    const identity = {
      kind: "directory",
      label: "ProjectA",
      repositoryKey: "github.com/fixture-org/projecta",
      repositoryKeys: ["github.com/fixture-org/projecta"],
    };
    expect(checkFederationTargetProject).toHaveBeenCalledWith("studio-work", identity);
    const studio = await screen.findByRole("menuitem", { name: /Studio Mac \/ work/ });
    // Same folder name, different repository: no project there.
    await waitFor(() => expect(studio).toHaveAttribute("aria-disabled", "true"));
    expect(studio).toHaveTextContent("No project");
    const laptop = screen.getByRole("menuitem", { name: /Laptop \/ home/ });
    await waitFor(() => expect(laptop).not.toHaveAttribute("aria-disabled", "true"));
    expect(laptop).not.toHaveTextContent("No project");

    await clickElement(laptop);
    expect(onCreateThreadOnFederationTarget).toHaveBeenCalledWith("laptop-home", identity);
  });

  it("offers the machines that can take a remote-only project in its card", async () => {
    const onCreateThreadOnFederationTarget = vi.fn(async () => undefined);
    renderSidebar([remoteOnlyDirectory], {
      onCreateThreadOnFederationTarget,
      newThreadFederationTargets: [
        {
          availability: "available",
          instanceId: "studio-work",
          label: "Studio Mac / work",
        },
      ],
    });

    fireEvent.mouseEnter(getDirectorySummary(/ProjectA/i));
    expect(await screen.findByText(
      "Not set up on this machine. Start a thread on a machine that has it, or use Add Directory to connect it here.",
    )).toBeInTheDocument();
    // No checkout here, so no path actions and no row for this machine.
    expect(screen.queryByText("Copy Path")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Studio Mac / work"));
    expect(onCreateThreadOnFederationTarget).toHaveBeenCalledWith(
      "studio-work",
      expect.objectContaining({ label: remoteOnlyDirectory.label }),
    );
  });

  describe("project card", () => {
    const peers: FederationThreadTarget[] = [
      { availability: "available", instanceId: "mini", label: "Mac mini / default", shortLabel: "Mac mini" },
      { availability: "available", instanceId: "build", label: "build-box / ci", shortLabel: "build-box" },
      { availability: "available", instanceId: "laptop", label: "Air / default", shortLabel: "Air" },
      { availability: "unsupported", instanceId: "old", label: "Old Mac / default" },
    ];
    const peerThread = (id: string, instanceId: string, updatedAt: number): NavigationThreadSummary => ({
      id,
      source: "codex",
      title: id,
      titleSource: "derived",
      linkedDirectories: [],
      inbox: { inInbox: true },
      threadStatus: "idle",
      updatedAt,
      federation: {
        ref: { backend: "codex", target: { scope: "remote", instanceId }, threadId: id },
        instanceLabel: instanceId,
      },
    });

    async function openCard(element: HTMLElement): Promise<HTMLElement> {
      fireEvent.mouseEnter(element);
      const title = await screen.findByText("New thread on");
      return title.closest(".project-card") as HTMLElement;
    }

    it("shows the path and runs Show in Finder, Copy Path and a new thread here", async () => {
      const onRevealPath = vi.fn();
      const onOpenLaunchpad = vi.fn(async () => undefined);
      renderSidebar([projectADirectory], { platform: "darwin", onRevealPath, onOpenLaunchpad });

      const card = await openCard(getDirectorySummary(/ProjectA/i));
      // The whole path for screen readers; the visible halves split it mid-path.
      expect(within(card).getByText("/Users/fixture-user/pwrdrvr/ProjectA")).toBeInTheDocument();
      expect(within(card).getByText("ProjectA", { selector: ".project-card__path-tail" })).toBeInTheDocument();

      fireEvent.click(within(card).getByText("Show in Finder"));
      expect(onRevealPath).toHaveBeenCalledWith("/Users/fixture-user/pwrdrvr/ProjectA", "ProjectA");

      const again = await openCard(getDirectorySummary(/ProjectA/i));
      await act(async () => {
        fireEvent.click(within(again).getByText("This Mac"));
      });
      expect(onOpenLaunchpad).toHaveBeenCalledWith(
        expect.objectContaining({ key: projectADirectory.key }),
        undefined,
      );
    });

    it("names the file manager per platform and leaves it out where nothing can show it", async () => {
      renderSidebar([projectADirectory], { platform: "win32" });
      const card = await openCard(getDirectorySummary(/ProjectA/i));
      expect(within(card).queryByText(/^Show in/)).not.toBeInTheDocument();
      expect(within(card).getByText("Copy Path")).toBeInTheDocument();
      expect(within(card).getByText("This PC")).toBeInTheDocument();
    });

    it("offers the two most recently used machines, then the full menu", async () => {
      const onCreateThreadOnFederationTarget = vi.fn(async () => undefined);
      renderSidebar([projectADirectory], {
        newThreadFederationTargets: peers,
        onCreateThreadOnFederationTarget,
        threads: [peerThread("t-build", "build", 100), peerThread("t-air", "laptop", 300)],
      });

      const card = await openCard(getDirectorySummary(/ProjectA/i));
      // The rows are pointer shortcuts, hidden from assistive tech.
      const rows = within(card).getAllByRole("button", { hidden: true })
        .map((button) => button.textContent)
        .filter((text) => text && !text.startsWith("Copy") && !text.startsWith("Show"));
      expect(rows).toEqual(["This machine", "Air", "build-box", "Other machines…"]);

      await act(async () => {
        fireEvent.click(within(card).getByText("Air"));
      });
      expect(onCreateThreadOnFederationTarget).toHaveBeenCalledWith(
        "laptop",
        expect.objectContaining({ label: "ProjectA", path: projectADirectory.path }),
      );

      const again = await openCard(getDirectorySummary(/ProjectA/i));
      fireEvent.click(within(again).getByText("Other machines…"));
      expect(await screen.findByRole("menu", {
        name: "Start a new thread in ProjectA on another machine",
      })).toBeInTheDocument();
    });

    // The card closes as the menu opens. Anchored to the card's row, the
    // menu floated where the card had been, under nothing; anchored to a
    // header scrolled out of the lane, it was clamped to the window's edge.
    const openOtherMachinesAt = async (machinesTop: number): Promise<{ left: string; top: string }> => {
      renderSidebar([projectADirectory], {
        newThreadFederationTargets: peers,
        onCreateThreadOnFederationTarget: async () => undefined,
        threads: [peerThread("t-build", "build", 100), peerThread("t-air", "laptop", 300)],
      });
      const card = await openCard(getDirectorySummary(/ProjectA/i));
      const more = within(card).getByText("Other machines…");
      const machines = ".directory-row__launchpad-cluster [aria-haspopup='menu']";
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.matches(machines)) return new DOMRect(300, machinesTop, 24, 24);
        if (this.matches(".project-card__target--more")) return new DOMRect(700, 500, 200, 28);
        if (this.matches(".sidebar__scroll-region")) return new DOMRect(0, 0, 320, 700);
        return new DOMRect(0, 0, 0, 0);
      });
      vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
        return (this.matches(machines) ? [new DOMRect(300, machinesTop, 24, 24)] : []) as unknown as DOMRectList;
      });
      try {
        fireEvent.click(more);
        const menu = await screen.findByRole("menu", { name: "Start a new thread in ProjectA on another machine" });
        await waitFor(() => expect(menu.style.visibility).not.toBe("hidden"));
        expect(document.querySelector(machines)).toHaveAttribute("aria-expanded", "true");
        return { left: menu.style.left, top: menu.style.top };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("opens Other machines… under the header's own machine button, not where the card was", async () => {
      expect(await openOtherMachinesAt(40)).toEqual({ left: "324px", top: "68px" });
    });

    it("opens Other machines… under the card when its header is scrolled out of the lane", async () => {
      // A header scrolled away is still laid out, so it has client rects.
      // The card's button (right edge 900) is clamped inside the window.
      expect(await openOtherMachinesAt(-200))
        .toEqual({ left: `${Math.min(900, window.innerWidth - 168 - 8)}px`, top: "532px" });
    });

    it("does not open on a brief pass over the header", () => {
      vi.useFakeTimers();
      try {
        renderSidebar([projectADirectory]);
        const header = getDirectorySummary(/ProjectA/i);
        fireEvent.mouseEnter(header);
        act(() => {
          vi.advanceTimersByTime(400);
        });
        fireEvent.mouseLeave(header);
        act(() => {
          vi.advanceTimersByTime(2000);
        });
        expect(screen.queryByText("New thread on")).not.toBeInTheDocument();

        fireEvent.mouseEnter(header);
        act(() => {
          vi.advanceTimersByTime(650);
        });
        expect(screen.getByText("New thread on")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("opens from the project index lane as well", async () => {
      renderSidebar([projectADirectory, projectBDirectory], { projectIndex: true });
      const card = await openCard(screen.getByRole("button", { name: "Jump to ProjectB" }));
      expect(within(card).getByText(projectBDirectory.path!)).toBeInTheDocument();
    });

    it("renders Scratch consistently across the project index lane, directory header, and hover card even for legacy Workspaces rows", async () => {
      const legacyWorkspaceDirectory: NavigationDirectorySummary = {
        key: "workspace:/Users/dev/.pwragent/projects",
        kind: "workspace",
        label: "Workspaces",
        path: "/Users/dev/.pwragent/projects",
        threadKeys: [],
        needsAttentionCount: 0,
      };
      renderSidebar([projectADirectory, legacyWorkspaceDirectory], { projectIndex: true });
      const laneButton = screen.getByRole("button", { name: "Jump to Scratch" });
      expect(laneButton).toHaveTextContent("Scratch");
      expect(screen.queryByRole("button", { name: "Jump to Workspaces" })).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Open new thread launchpad for Scratch" }),
      ).toBeInTheDocument();
      const card = await openCard(laneButton);
      expect(within(card).getByText("Scratch")).toBeInTheDocument();
      expect(within(card).queryByText("Workspaces")).not.toBeInTheDocument();
    });

    it("opens a lane name's card beside the lane, and a header's beside the sidebar", () => {
      // Both used to open past the sidebar, so a lane name's card landed over
      // the transcript, the thread list's width away from the name.
      const rectOf = (left: number, right: number, top = 0, height = 0): DOMRect => ({
        bottom: top + height,
        height,
        left,
        right,
        top,
        width: right - left,
        x: left,
        y: top,
        toJSON: () => ({}),
      });
      const innerWidth = window.innerWidth;
      vi.useFakeTimers();
      try {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
        fc.assert(
          fc.property(
            fc.integer({ min: 60, max: 220 }),
            fc.integer({ min: 200, max: 480 }),
            (laneWidth, listWidth) => {
              cleanup();
              const sidebarRight = laneWidth + listWidth;
              const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
                .mockImplementation(function getBoundingClientRect(this: HTMLElement) {
                  if (this.classList.contains("project-card")) {
                    const left = Number.parseFloat(this.style.left) || 0;
                    return rectOf(left, left + 272, 0, 220);
                  }
                  if (this.classList.contains("project-index-pane")) return rectOf(0, laneWidth, 0, 600);
                  if (this.classList.contains("sidebar")) return rectOf(0, sidebarRight, 0, 600);
                  return rectOf(0, 0, 40, 24);
                });
              try {
                renderSidebar([projectADirectory, projectBDirectory], { projectIndex: true });
                const laneName = screen.getByRole("button", { name: "Jump to ProjectB" });
                fireEvent.mouseEnter(laneName);
                act(() => {
                  vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS + 50);
                });
                const laneCard = document.querySelector<HTMLElement>(".project-card");
                expect(laneCard).toHaveTextContent("ProjectB");
                expect(laneCard?.style.left).toBe(`${laneWidth + TOOLTIP_GAP}px`);

                // The bridge swaps to the header's card once the pointer rests there.
                fireEvent.mouseLeave(laneName);
                fireEvent.mouseEnter(getDirectorySummary(/ProjectA/i));
                expect(document.querySelector<HTMLElement>(".project-card")).toHaveTextContent("ProjectB");
                act(() => {
                  vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
                });
                const headerCard = document.querySelector<HTMLElement>(".project-card");
                expect(headerCard).toHaveTextContent("ProjectA");
                expect(headerCard?.style.left).toBe(`${sidebarRight + TOOLTIP_GAP}px`);
              } finally {
                cleanup();
                rects.mockRestore();
              }
            },
          ),
          { numRuns: 12 },
        );
      } finally {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: innerWidth });
        vi.useRealTimers();
      }
    });

    it("names the open card as the header's description", async () => {
      renderSidebar([projectADirectory]);
      const header = getDirectorySummary(/ProjectA/i);
      const card = await openCard(header);
      expect(header).toHaveAttribute("aria-describedby", card.id);
      act(() => {
        fireEvent.pointerDown(header);
      });
      await waitFor(() => expect(header).not.toHaveAttribute("aria-describedby"));
    });

    it("keeps the plain tooltip for a remote-only project when no machine can be started on", async () => {
      renderSidebar([remoteOnlyDirectory], { newThreadFederationTargets: peers });
      fireEvent.mouseEnter(getDirectorySummary(/ProjectA/i));
      expect(await screen.findByText(
        "This project isn't set up on this machine. Use + to start a thread on a machine that has it, or Add Directory to connect it here.",
      )).toBeInTheDocument();
      expect(screen.queryByText("New thread on")).not.toBeInTheDocument();
    });

    it("adds Show in Finder and Copy Path to the project's menu", async () => {
      const onRevealPath = vi.fn();
      renderSidebar([projectADirectory], {
        platform: "darwin",
        onRevealPath,
        onSetDirectoryPin: async () => undefined,
      });
      fireEvent.contextMenu(getDirectorySummary(/ProjectA/i));
      const menu = await screen.findByRole("menu");
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Show in Finder" }));
      expect(onRevealPath).toHaveBeenCalledWith(projectADirectory.path, "ProjectA");

      fireEvent.contextMenu(getDirectorySummary(/ProjectA/i));
      expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Copy Path" }))
        .toBeInTheDocument();
    });
  });

  it("keeps the remote-only explanation on keyboard focus", async () => {
    renderSidebar([remoteOnlyDirectory], {
      onCreateThreadOnFederationTarget: async () => undefined,
      newThreadFederationTargets: [
        {
          availability: "available",
          instanceId: "studio-work",
          label: "Studio Mac / work",
        },
      ],
    });

    fireEvent.focus(getDirectorySummary(/ProjectA/i));
    expect(await screen.findByText(
      "This project isn't set up on this machine. Use + to start a thread on a machine that has it, or Add Directory to connect it here.",
    )).toBeInTheDocument();
  });

  it("still offers nothing on a remote-only project when no machine is connected", () => {
    renderSidebar([remoteOnlyDirectory], { newThreadFederationTargets: [] });

    expect(
      screen.queryByRole("button", { name: /ProjectA on another machine/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /launchpad for ProjectA/ }),
    ).not.toBeInTheDocument();
    // No cluster, so the counts must not fade to a blank edge on hover.
    expect(directoryHeader(/ProjectA/i)).not.toHaveClass(
      "directory-row__header--with-launchpad",
    );
  });

  it("omits the chevron entirely when the federation offers no machines", () => {
    renderSidebar([projectADirectory], { newThreadFederationTargets: [] });

    const launchpad = screen.getByRole("button", {
      name: "Open new thread launchpad for ProjectA",
    });
    expect(launchpad).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "Start a new thread in ProjectA on another machine",
      }),
    ).not.toBeInTheDocument();
    // Without a second half there is no group to express, and the group tint
    // would only composite under the button's own hover pill and darken it.
    expect(launchpad.parentElement).not.toHaveClass(
      "directory-row__launchpad-cluster--split",
    );
  });

  it("opens a context menu offering Pin Directory on an unpinned row", async () => {
    const onSetDirectoryPin = vi.fn(async () => undefined);

    renderSidebar([projectADirectory], {
      onSetDirectoryPin,
      onReorderDirectoryPins: async () => undefined,
    });

    const summary = getDirectorySummary(/ProjectA/i);
    fireEvent.contextMenu(summary);

    const pinItem = await screen.findByRole("menuitem", {
      name: "Pin Directory",
    });
    expect(pinItem).toBeInTheDocument();
    await clickElement(pinItem);

    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: projectADirectory.key }), true);
    // Menu dismisses on action — the menuitem should no longer be
    // mounted after the click.
    expect(
      screen.queryByRole("menuitem", { name: "Pin Directory" }),
    ).not.toBeInTheDocument();
  });

  it("opens a context menu offering Unpin Directory on a pinned row", async () => {
    const onSetDirectoryPin = vi.fn(async () => undefined);
    const pinned: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };

    renderSidebar([pinned], {
      onSetDirectoryPin,
      onReorderDirectoryPins: async () => undefined,
    });

    const summary = getDirectorySummary(/ProjectA/i);
    fireEvent.contextMenu(summary);

    const unpinItem = await screen.findByRole("menuitem", {
      name: "Unpin Directory",
    });
    await clickElement(unpinItem);

    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: pinned.key }), false);
  });

  it("opens a project's forge permissions from its context menu", async () => {
    const onOpenForgePermissions = vi.fn();
    // The directory index row's origin remote, which the fixture forwards.
    const withOrigin = {
      ...projectADirectory,
      repositoryKey: "github.com/pwrdrvr/ProjectA",
    };

    renderSidebar([withOrigin, projectBDirectory], {
      onOpenForgePermissions,
      onSetDirectoryPin: async () => undefined,
    });

    fireEvent.contextMenu(getDirectorySummary(/ProjectA/i));
    await clickElement(
      await screen.findByRole("menuitem", { name: "Forge Permissions…" }),
    );

    expect(onOpenForgePermissions).toHaveBeenCalledWith("github.com/pwrdrvr/ProjectA");
    expect(
      screen.queryByRole("menuitem", { name: "Forge Permissions…" }),
    ).not.toBeInTheDocument();

    // A project without an origin has no repository to write rules for.
    fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
    await screen.findByRole("menuitem", { name: "Pin Directory" });
    expect(
      screen.queryByRole("menuitem", { name: "Forge Permissions…" }),
    ).not.toBeInTheDocument();
  });

  it("opens the context menu for workspace rows (workspaces are pinnable)", async () => {
    const onSetDirectoryPin = vi.fn(async () => undefined);

    renderSidebar([workspaceDirectory, projectADirectory], {
      onSetDirectoryPin,
      onReorderDirectoryPins: async () => undefined,
    });

    const workspaceSummary = getDirectorySummary(/Scratch/i);
    fireEvent.contextMenu(workspaceSummary);

    const pinItem = await screen.findByRole("menuitem", {
      name: "Pin Directory",
    });
    await clickElement(pinItem);

    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: workspaceDirectory.key }), true);
  });

  it("never opens the context menu for the unlinked pseudo-directory bucket", () => {
    const onSetDirectoryPin = vi.fn(async () => undefined);

    renderSidebar([unlinkedDirectory, projectADirectory], {
      onSetDirectoryPin,
      onReorderDirectoryPins: async () => undefined,
    });

    const unlinkedSummary = getDirectorySummary(/No linked directory/i);
    fireEvent.contextMenu(unlinkedSummary);

    expect(
      screen.queryByRole("menuitem", { name: "Pin Directory" }),
    ).not.toBeInTheDocument();
    expect(onSetDirectoryPin).not.toHaveBeenCalled();
  });

  it("suppresses the synthetic post-drag click on the directory summary button", async () => {
    // The browser fires a click on the element under the pointer when a
    // drag releases. The drag session swallows that one click and stops
    // listening POST_DRAG_CLICK_SUPPRESS_MS after release, so it can never
    // get stuck. This test covers both halves: (1) a click right after the
    // release is suppressed, and (2) a later click toggles the project.
    const pinnedA: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
      threadKeys: ["codex:thread-1"],
    };
    const pinnedB: NavigationDirectorySummary = {
      ...projectBDirectory,
      pinnedRank: "2048",
      threadKeys: [],
    };

    renderSidebar([pinnedA, pinnedB], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });

    // Initial state: ProjectA's row is collapsed (no selected
    // thread, no launchpad selected). aria-expanded === "false".
    const summary = getDirectorySummary(/ProjectA/i);
    expect(summary.getAttribute("aria-expanded")).toBe("false");

    // A real drag gesture: lift, move onto B, release.
    layoutDirectoryHeaders([[/ProjectA/i, 0], [/ProjectB/i, 30]], 60);
    startThreadPinPointerDrag(directoryHeader(/ProjectA/i), { x: 50, y: 10 });
    moveThreadPinPointer({ x: 50, y: 50 });
    await act(async () => {
      releaseThreadPinPointer({ x: 50, y: 50 });
    });

    // The synthetic post-drag click that browsers fire on the
    // element under the mouse should be suppressed — the row must
    // stay collapsed.
    await act(async () => {
      fireEvent.click(summary);
    });
    expect(summary.getAttribute("aria-expanded")).toBe("false");

    // After the suppression window elapses, a normal click toggles
    // expand again. POST_DRAG_CLICK_SUPPRESS_MS is 150ms; wait
    // longer than that, then click.
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    await act(async () => { fireEvent.click(summary); });
    expect(summary.getAttribute("aria-expanded")).toBe("true");
  });

  it("does not re-expand a user-collapsed directory when another directory is unpinned", async () => {
    // Regression: the auto-expand effect in DirectoriesList runs on
    // every `props.directories` reference change, not just on
    // `selectedItemKey` change. Its skip check used
    // `if (current[directory.key])` — but `false` (user explicitly
    // collapsed) is falsy, so the effect re-overrode the user's
    // collapse every time directories changed. Triggered visibly
    // when right-clicking → "Unpin Directory" on directory A:
    //   1. unpin mutates `directories` (A loses pinnedRank)
    //   2. effect re-runs, finds B contains the selected thread,
    //      sees current[B] === false, overwrites to true
    //   3. B silently expands behind the user's back
    const threadInB = {
      ...sharedThread,
      id: "thread-in-projectb",
      title: "Work happening in ProjectB",
      linkedDirectories: [
        {
          id: "dir-projectb",
          label: "ProjectB",
          path: projectBDirectory.path!,
          kind: "local" as const,
        },
      ],
    };
    const threadKey = "codex:thread-in-projectb";

    const pinnedA: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };
    const pinnedB: NavigationDirectorySummary = {
      ...projectBDirectory,
      pinnedRank: "2048",
      threadKeys: [threadKey],
    };

    const onSetDirectoryPin = vi.fn(async () => undefined);

    const { rerender } = render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[pinnedA, pinnedB]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={threadKey}
        threads={[threadInB]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryPin={onSetDirectoryPin}
        onReorderDirectoryPins={async () => undefined}
      />,
    );

    // The auto-expand effect runs on mount with `selectedItemKey`
    // pointing at a thread in B → B opens automatically. That's
    // the intended behavior (drop the user into the directory
    // they're working in).
    const bSummary = getDirectorySummary(/ProjectB/i);
    await waitFor(() => {
      expect(bSummary.getAttribute("aria-expanded")).toBe("true");
    });

    // User explicitly collapses B (they don't want the threads list
    // taking sidebar space right now). expandedByKey[B] = false.
    fireEvent.click(bSummary);
    expect(bSummary.getAttribute("aria-expanded")).toBe("false");

    // Now: user right-clicks A and unpins it. The IPC fan-out
    // produces a new `directories` array with A's pinnedRank
    // gone (modeled here as a direct rerender — the optimistic
    // patcher in useThreadNavigation does the equivalent).
    const unpinnedA: NavigationDirectorySummary = {
      ...pinnedA,
      pinnedRank: undefined,
    };
    rerender(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[unpinnedA, pinnedB]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={threadKey}
        threads={[threadInB]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryPin={onSetDirectoryPin}
        onReorderDirectoryPins={async () => undefined}
      />,
    );

    // The user's explicit collapse of B must survive the unrelated
    // unpin of A. Before the fix, the auto-expand effect would
    // re-fire and silently re-open B.
    const bSummaryAfter = getDirectorySummary(/ProjectB/i);
    expect(bSummaryAfter.getAttribute("aria-expanded")).toBe("false");
  });

  it("dismisses any open directory context menu when a thread context menu opens", async () => {
    // Regression: a `contextmenu` event doesn't fire the
    // document-level `click` listener that normally dismisses
    // open menus. Before the fix, right-clicking a directory →
    // right-clicking a thread (without an intervening left-click)
    // left both menus stacked on top of each other.
    //
    // The directory→thread direction was already symmetric
    // (`openDirectoryContextMenu` clears `contextMenu` itself),
    // so this test locks the formerly-broken direction only.
    const onSetThreadPin = vi.fn(async () => undefined);
    const pinnedA: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
      threadKeys: ["codex:thread-1"],
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[pinnedA]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        // selectedItemKey points at the thread inside A so the
        // auto-expand effect opens A on mount — that's the only
        // way a thread row inside the Directories lens becomes
        // visible to right-click.
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadPin={onSetThreadPin}
        onSetDirectoryPin={async () => undefined}
        onReorderDirectoryPins={async () => undefined}
      />,
    );

    // Right-click directory A → directory menu opens.
    const directorySummary = getDirectorySummary(/ProjectA/i);
    fireEvent.contextMenu(directorySummary);
    await screen.findByRole("menuitem", { name: "Unpin Directory" });

    // Right-click the thread row inside A (no intervening left
    // click) → `openThreadContextMenu` runs. The directory menu
    // must dismiss as a side-effect.
    const threadRow = screen
      .getByRole("button", { name: /Cross-project cleanup/i })
      .closest(".thread-row-shell") as HTMLElement;
    fireEvent.contextMenu(threadRow);

    await screen.findByRole("menuitemcheckbox", { name: "Pinned" });
    expect(
      screen.queryByRole("menuitem", { name: "Unpin Directory" }),
    ).not.toBeInTheDocument();
  });

  it("exposes Move Up / Move Down with shortcut hints on a pinned directory's context menu", async () => {
    stubMacPlatform();
    // Discoverability: the Cmd+Shift+Arrow keyboard shortcut for
    // reordering pinned directories is invisible without a
    // surfaced affordance. Mirrors the macOS-native pattern of
    // showing the shortcut hint inline on the menu item.
    const onReorderDirectoryPins = vi.fn(async () => undefined);
    const pinnedTop: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };
    const pinnedMiddle: NavigationDirectorySummary = {
      ...projectBDirectory,
      pinnedRank: "2048",
    };
    const pinnedBottom: NavigationDirectorySummary = {
      key: "directory:/Users/fixture-user/pwrdrvr/ProjectC",
      kind: "directory",
      label: "ProjectC",
      path: "/Users/fixture-user/pwrdrvr/ProjectC",
      threadKeys: [],
      needsAttentionCount: 0,
      latestUpdatedAt: 3000,
      pinnedRank: "3072",
    };

    renderSidebar([pinnedTop, pinnedMiddle, pinnedBottom], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins,
    });

    // Right-click the middle pinned directory — both Move Up and
    // Move Down should be enabled.
    fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
    const moveUp = await screen.findByRole("menuitem", { name: /Move Up/i });
    const moveDown = await screen.findByRole("menuitem", {
      name: /Move Down/i,
    });
    expect(moveUp).not.toBeDisabled();
    expect(moveDown).not.toBeDisabled();
    expect(moveUp).toHaveTextContent("⇧⌘↑");
    expect(moveDown).toHaveTextContent("⇧⌘↓");
    expect(moveUp).toHaveAttribute("aria-keyshortcuts", "Meta+Shift+ArrowUp");
    expect(moveDown).toHaveAttribute(
      "aria-keyshortcuts",
      "Meta+Shift+ArrowDown",
    );

    // Click Move Down → the middle directory should move past the
    // bottom one, producing [top, bottom, middle].
    await clickElement(moveDown);
    expect(onReorderDirectoryPins).toHaveBeenCalledWith([
      pinnedTop.key,
      pinnedBottom.key,
      pinnedMiddle.key,
    ], { key: pinnedMiddle.key, direction: "down" });
  });

  it("disables Move Up on the top pinned directory and Move Down on the bottom", async () => {
    const pinnedTop: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };
    const pinnedBottom: NavigationDirectorySummary = {
      ...projectBDirectory,
      pinnedRank: "2048",
    };

    renderSidebar([pinnedTop, pinnedBottom], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });

    // Top: Move Up disabled, Move Down enabled
    fireEvent.contextMenu(getDirectorySummary(/ProjectA/i));
    expect(
      await screen.findByRole("menuitem", { name: /Move Up/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole("menuitem", { name: /Move Down/i }),
    ).not.toBeDisabled();

    // Dismiss + open the bottom row's menu
    fireEvent.click(document.body);
    fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
    expect(
      await screen.findByRole("menuitem", { name: /Move Up/i }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("menuitem", { name: /Move Down/i }),
    ).toBeDisabled();
  });

  it("omits Move Up / Move Down entirely from an unpinned directory's context menu", async () => {
    renderSidebar([projectADirectory], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });

    fireEvent.contextMenu(getDirectorySummary(/ProjectA/i));
    await screen.findByRole("menuitem", { name: "Pin Directory" });
    expect(
      screen.queryByRole("menuitem", { name: /Move Up/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /Move Down/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps the directory menu open after a Move click so the user can chain reorders", async () => {
    // The keyboard shortcut path lets a user mash Cmd+Shift+↓
    // repeatedly. The menu path should not force a re-right-click
    // between every Move — that's a UX downgrade. Pin/Unpin
    // still dismiss because those are terminal actions.
    const pinnedTop: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };
    const pinnedMiddle: NavigationDirectorySummary = {
      ...projectBDirectory,
      pinnedRank: "2048",
    };
    const pinnedBottom: NavigationDirectorySummary = {
      key: "directory:/Users/fixture-user/pwrdrvr/ProjectC",
      kind: "directory",
      label: "ProjectC",
      path: "/Users/fixture-user/pwrdrvr/ProjectC",
      threadKeys: [],
      needsAttentionCount: 0,
      latestUpdatedAt: 3000,
      pinnedRank: "3072",
    };

    renderSidebar([pinnedTop, pinnedMiddle, pinnedBottom], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });

    fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
    const moveDown = await screen.findByRole("menuitem", {
      name: /Move Down/i,
    });
    await clickElement(moveDown);

    // Menu must still be mounted after the Move click — the
    // Pin / Unpin item is the marker that the same menu is
    // still open.
    expect(
      screen.queryByRole("menuitem", { name: /Unpin Directory/i }),
    ).toBeInTheDocument();
  });

  it("dismisses the directory menu after Pin / Unpin (terminal action)", async () => {
    const pinned: NavigationDirectorySummary = {
      ...projectADirectory,
      pinnedRank: "1024",
    };

    renderSidebar([pinned], {
      onSetDirectoryPin: async () => undefined,
      onReorderDirectoryPins: async () => undefined,
    });

    fireEvent.contextMenu(getDirectorySummary(/ProjectA/i));
    const unpinItem = await screen.findByRole("menuitem", {
      name: "Unpin Directory",
    });
    await clickElement(unpinItem);

    // Unlike Move, the Unpin item collapses the menu.
    expect(
      screen.queryByRole("menuitem", { name: /Unpin Directory/i }),
    ).not.toBeInTheDocument();
  });

  describe("Forge Automation", () => {
    const PAUSED: ProjectForgeAutomation = {
      ...DEFAULT_PROJECT_FORGE_AUTOMATION,
      autoFixMergeConflicts: false,
      paused: true,
      pausedAt: 1_000,
    };
    const heldWakeup: ProjectHeldWakeup = {
      entryId: "entry-1",
      backend: "codex",
      threadId: "thread-1",
      threadTitle: "Shared GitHub rate limits",
      source: "monitor",
      summary: "Monitor finished: \"Watch the nightly run\"",
      createdAt: 1_500,
    };

    it("offers Pause Forge Activity and Forge Automation… on a local project", async () => {
      renderSidebar([projectBDirectory], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation: vi.fn(async () => undefined),
      });
      fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
      const menu = await screen.findByRole("menu");
      expect(menu).toHaveClass("thread-context-menu--check-column");
      const pause = within(menu).getByRole("menuitemcheckbox", { name: "Pause Forge Activity" });
      expect(pause).toHaveAttribute("aria-checked", "false");
      expect(within(menu).getByRole("menuitem", { name: "Forge Automation…" })).toBeInTheDocument();
    });

    it("leaves both items off a workspace row, and off every row without an owner to save to", async () => {
      renderSidebar([workspaceDirectory, projectBDirectory], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation: vi.fn(async () => undefined),
      });
      fireEvent.contextMenu(getDirectorySummary(/Scratch/i));
      expect(await screen.findByRole("menuitem", { name: "Pin Directory" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitemcheckbox", { name: "Pause Forge Activity" })).not.toBeInTheDocument();
      expect(screen.getByRole("menu")).not.toHaveClass("thread-context-menu--check-column");
      cleanup();

      renderSidebar([projectBDirectory], { onSetDirectoryPin: async () => undefined });
      fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
      expect(await screen.findByRole("menuitem", { name: "Pin Directory" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Forge Automation…" })).not.toBeInTheDocument();
    });

    it("leaves both items out of a peer window whose owner does not advertise them", async () => {
      (window as unknown as { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = {
        scope: "remote",
        instanceId: "remote-instance",
      };
      renderSidebar([projectBDirectory], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation: vi.fn(async () => undefined),
      });
      fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
      expect(await screen.findByRole("menuitem", { name: "Pin Directory" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitemcheckbox", { name: "Pause Forge Activity" })).not.toBeInTheDocument();
    });

    it("offers both items in a peer window whose owner advertises them, and pauses there", async () => {
      (window as unknown as { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = {
        scope: "remote",
        instanceId: "remote-instance",
      };
      const onSetProjectForgeAutomation = vi.fn(async () => undefined);
      renderSidebar([projectBDirectory], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation,
        federationOwnerForgeAutomation: true,
      });
      fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByRole("menuitem", { name: "Forge Automation…" })).toBeInTheDocument();
      await clickElement(within(menu).getByRole("menuitemcheckbox", { name: "Pause Forge Activity" }));
      expect(onSetProjectForgeAutomation).toHaveBeenCalledWith(
        expect.objectContaining({ key: projectBDirectory.key }),
        { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: expect.any(Number) },
      );
    });

    it("marks a peer's paused project with the owner's state", () => {
      (window as unknown as { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = {
        scope: "remote",
        instanceId: "remote-instance",
      };
      renderSidebar([{ ...projectBDirectory, forgeAutomation: PAUSED }], {
        onSetDirectoryPin: async () => undefined,
      });
      expect(getDirectorySummary(/ProjectB/i)).toHaveAccessibleName("ProjectB, Paused, forge activity paused");
    });

    describe("on a placeholder for a peer's project", () => {
      const placeholder: NavigationDirectorySummary = {
        key: "unconfigured-directory:projectc",
        kind: "directory",
        label: "ProjectC",
        localAvailability: "unconfigured",
        threadKeys: [],
        needsAttentionCount: 0,
        latestUpdatedAt: 3000,
        forgeAutomation: PAUSED,
        peerProject: {
          target: { scope: "remote", instanceId: "peer-owner" },
          directoryKey: "directory:/Users/peer/ProjectC",
        },
      };

      it("marks the project paused as its owner stored it", () => {
        renderSidebar([placeholder], { onSetDirectoryPin: async () => undefined });
        const header = getDirectorySummary(/ProjectC/i);
        expect(header).toHaveAccessibleName(
          "ProjectC, Paused, not configured on this instance, forge activity paused",
        );
        // No menu to point at while the peer cannot take a change.
        expect(header.querySelector(".directory-row__paused"))
          .toHaveAttribute("data-tooltip", "Forge activity paused.");
      });

      it("offers only the Forge Automation items once the peer advertises them, and resumes there", async () => {
        const onSetProjectForgeAutomation = vi.fn(async () => undefined);
        const onListProjectHeldWakeups = vi.fn(async () => []);
        renderSidebar([placeholder], {
          onSetDirectoryPin: async () => undefined,
          onRemoveDirectory: () => undefined,
          onOpenForgePermissions: () => undefined,
          onSetProjectForgeAutomation,
          onListProjectHeldWakeups,
          peerForgeAutomationInstanceIds: new Set(["peer-owner"]),
        });
        fireEvent.contextMenu(getDirectorySummary(/ProjectC/i));
        const menu = await screen.findByRole("menu");
        const pause = within(menu).getByRole("menuitemcheckbox", { name: "Pause Forge Activity" });
        expect(pause).toHaveAttribute("aria-checked", "true");
        expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent))
          .toEqual(["Forge Automation…"]);
        expect(getDirectorySummary(/ProjectC/i).querySelector(".directory-row__paused"))
          .toHaveAttribute("data-tooltip", "Forge activity paused. Right-click for Forge Automation.");
        await clickElement(pause);
        await waitFor(() => expect(onSetProjectForgeAutomation).toHaveBeenCalledTimes(1));
        expect(onListProjectHeldWakeups).toHaveBeenCalledWith(
          expect.objectContaining({ key: placeholder.key }),
        );
        const { pausedAt: _pausedAt, ...resumed } = PAUSED;
        expect(onSetProjectForgeAutomation).toHaveBeenCalledWith(
          expect.objectContaining({ key: placeholder.key, peerProject: placeholder.peerProject }),
          { ...resumed, paused: false },
          expect.anything(),
        );
      });

      it("offers the items as soon as the peer starts advertising them", async () => {
        const overrides = {
          onSetDirectoryPin: async () => undefined,
          onSetProjectForgeAutomation: vi.fn(async () => undefined),
        };
        const { rerender } = renderSidebar([placeholder], overrides);
        // The peer connects after the first render; nothing else re-renders.
        rerender({ ...overrides, peerForgeAutomationInstanceIds: new Set(["peer-owner"]) });
        expect(getDirectorySummary(/ProjectC/i).querySelector(".directory-row__paused"))
          .toHaveAttribute("data-tooltip", "Forge activity paused. Right-click for Forge Automation.");
        fireEvent.contextMenu(getDirectorySummary(/ProjectC/i));
        expect(await screen.findByRole("menuitemcheckbox", { name: "Pause Forge Activity" }))
          .toBeInTheDocument();
      });

      it("opens no menu while the peer does not advertise them", () => {
        renderSidebar([placeholder], {
          onSetDirectoryPin: async () => undefined,
          onSetProjectForgeAutomation: vi.fn(async () => undefined),
          peerForgeAutomationInstanceIds: new Set(["another-peer"]),
        });
        fireEvent.contextMenu(getDirectorySummary(/ProjectC/i));
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      });
    });

    it("pauses in place, keeping the stored switches and the menu open", async () => {
      const onSetProjectForgeAutomation = vi.fn(async () => undefined);
      const narrowed: ProjectForgeAutomation = { ...DEFAULT_PROJECT_FORGE_AUTOMATION, autoFixCiFailures: false };
      renderSidebar([{ ...projectBDirectory, forgeAutomation: narrowed }], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation,
      });
      fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
      await clickElement(await screen.findByRole("menuitemcheckbox", { name: "Pause Forge Activity" }));
      expect(onSetProjectForgeAutomation).toHaveBeenCalledWith(
        expect.objectContaining({ key: projectBDirectory.key }),
        { ...narrowed, paused: true, pausedAt: expect.any(Number) },
      );
      expect(screen.getByRole("menuitemcheckbox", { name: "Pause Forge Activity" })).toBeInTheDocument();
    });

    it("marks a paused project's header and resumes at once when nothing is held", async () => {
      const onSetProjectForgeAutomation = vi.fn(async () => undefined);
      const onListProjectHeldWakeups = vi.fn(async () => []);
      renderSidebar([{ ...projectBDirectory, forgeAutomation: PAUSED }], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation,
        onListProjectHeldWakeups,
      });
      const header = getDirectorySummary(/ProjectB/i);
      expect(header).toHaveAccessibleName("ProjectB, Paused, forge activity paused");
      const pill = header.querySelector(".directory-row__paused");
      expect(pill).toHaveTextContent("Paused");
      expect(pill).toHaveAttribute("data-tooltip", "Forge activity paused. Right-click for Forge Automation.");

      fireEvent.contextMenu(header);
      const pause = await screen.findByRole("menuitemcheckbox", { name: "Pause Forge Activity" });
      expect(pause).toHaveAttribute("aria-checked", "true");
      await clickElement(pause);
      await waitFor(() => expect(onSetProjectForgeAutomation).toHaveBeenCalledTimes(1));
      expect(onListProjectHeldWakeups).toHaveBeenCalledWith(expect.objectContaining({ key: projectBDirectory.key }));
      const { pausedAt: _pausedAt, ...resumed } = PAUSED;
      expect(onSetProjectForgeAutomation).toHaveBeenCalledWith(
        expect.objectContaining({ key: projectBDirectory.key }),
        { ...resumed, paused: false },
        expect.anything(),
      );
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("lists held wake-ups before resuming", async () => {
      const onSetProjectForgeAutomation = vi.fn(async () => undefined);
      renderSidebar([{ ...projectBDirectory, forgeAutomation: PAUSED }], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation,
        onListProjectHeldWakeups: vi.fn(async () => [heldWakeup]),
        onResolveProjectHeldWakeups: vi.fn(async () => ({ results: [] })),
      });
      fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
      await clickElement(await screen.findByRole("menuitemcheckbox", { name: "Pause Forge Activity" }));
      const dialog = await screen.findByRole("dialog", { name: "Resume forge activity in ProjectB?" });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(within(dialog).getByText("Shared GitHub rate limits")).toBeInTheDocument();
      expect(onSetProjectForgeAutomation).not.toHaveBeenCalled();

      await clickElement(within(dialog).getByRole("button", { name: "Resume" }));
      await waitFor(() => expect(onSetProjectForgeAutomation).toHaveBeenCalledWith(
        expect.objectContaining({ key: projectBDirectory.key }),
        expect.objectContaining({ paused: false, autoFixMergeConflicts: false }),
        { reportError: false },
      ));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    describe("from another surface", () => {
      const threadInProjectB = {
        linkedDirectories: [
          { id: "dir-b", label: "ProjectB", path: projectBDirectory.path!, kind: "local" as const },
        ],
      };
      /**
       * The composer menu's view of the opener: its item goes away as the
       * dialog opens, so focus has to go back to the menu's trigger.
       */
      function OpenerProbe() {
        const opener = useForgeAutomationOpener();
        const trigger = useRef<HTMLButtonElement>(null);
        const [menuOpen, setMenuOpen] = useState(true);
        const project = opener?.projectFor(threadInProjectB);
        if (!project) return <span>No opener</span>;
        return (
          <>
            <button ref={trigger} type="button">Menu trigger</button>
            {menuOpen ? (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  opener!.open(threadInProjectB, trigger);
                }}
              >
                {`Open for ${project}`}
              </button>
            ) : null}
          </>
        );
      }
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ThreadForgeAutomationProvider directories={[projectBDirectory]}>
          {children}
          <OpenerProbe />
        </ThreadForgeAutomationProvider>
      );

      it("opens this sidebar's dialog for the thread's project, and returns focus to the opener", async () => {
        renderSidebar([projectBDirectory], {
          onSetDirectoryPin: async () => undefined,
          onSetProjectForgeAutomation: vi.fn(async () => undefined),
          wrapper,
        });
        const opener = await screen.findByRole("button", { name: "Open for ProjectB" });
        opener.focus();
        fireEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Forge Automation" });
        expect(within(dialog).getByText(/^ProjectB/)).toBeInTheDocument();
        expect(screen.getAllByRole("dialog")).toHaveLength(1);
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        await waitFor(() => expect(screen.getByRole("button", { name: "Menu trigger" })).toHaveFocus());
      });

      it("offers nothing where the sidebar's menu would not: no owner to save to, or a peer window whose owner does not advertise it", async () => {
        renderSidebar([projectBDirectory], { onSetDirectoryPin: async () => undefined, wrapper });
        expect(await screen.findByText("No opener")).toBeInTheDocument();
        cleanup();

        (window as unknown as { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = {
          scope: "remote",
          instanceId: "remote-instance",
        };
        const { rerender } = renderSidebar([projectBDirectory], {
          onSetDirectoryPin: async () => undefined,
          onSetProjectForgeAutomation: vi.fn(async () => undefined),
          wrapper,
        });
        expect(await screen.findByText("No opener")).toBeInTheDocument();
        rerender({
          onSetDirectoryPin: async () => undefined,
          onSetProjectForgeAutomation: vi.fn(async () => undefined),
          federationOwnerForgeAutomation: true,
          wrapper,
        });
        expect(await screen.findByRole("button", { name: "Open for ProjectB" })).toBeInTheDocument();
      });
    });

    it("opens Forge Automation… as a dialog and saves it", async () => {
      const onSetProjectForgeAutomation = vi.fn(async () => undefined);
      renderSidebar([{ ...projectBDirectory, repositoryKey: "github.com/fixture/ProjectB" } as NavigationDirectorySummary], {
        onSetDirectoryPin: async () => undefined,
        onSetProjectForgeAutomation,
      });
      fireEvent.contextMenu(getDirectorySummary(/ProjectB/i));
      await clickElement(await screen.findByRole("menuitem", { name: "Forge Automation…" }));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      const dialog = screen.getByRole("dialog", { name: "Forge Automation" });
      expect(within(dialog).getByText("ProjectB · github.com/fixture/ProjectB")).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "Merge conflicts" }));
      await clickElement(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(onSetProjectForgeAutomation).toHaveBeenCalledWith(
        expect.objectContaining({ key: projectBDirectory.key }),
        { ...DEFAULT_PROJECT_FORGE_AUTOMATION, autoFixMergeConflicts: false },
        { reportError: false },
      ));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });
  });
});

describe("Sidebar thread pinning Move items", () => {
  // Move Up / Move Down only surface where a pinned section renders, so a
  // reorder visibly moves the row: Directories, and the Pinned group of
  // Updated and Created (pinned-group.test.tsx).
  const pinnedThreadsDirectory = (
    threadKeys: string[],
  ): NavigationDirectorySummary => ({
    ...directories[0]!,
    needsAttentionCount: 0,
    threadKeys,
  });

  it("moves a colliding remote pin above a newer local pin", async () => {
    // A local auto-pin used to reuse a viewer-owned remote rank. Recency then
    // put the newer local row first, but Move Up must still submit one global
    // order that places the remote row above it.
    const onReorderThreadPins = vi.fn(async () => undefined);
    const codexTop = {
      ...sharedThread,
      id: "codex-top",
      title: "Codex top pin",
      source: "codex" as const,
      pinnedRank: "1024",
      updatedAt: 2_000,
    };
    const grokMiddle = {
      ...sharedThread,
      id: "grok-middle",
      title: "Grok middle pin",
      source: "acp:grok" as const,
      pinnedRank: "1024",
      updatedAt: 1_000,
      federation: {
        ref: {
          backend: "acp:grok" as const,
          target: { scope: "remote" as const, instanceId: "peer-laptop" },
          threadId: "grok-middle",
        },
        instanceLabel: "Laptop",
        peerStatus: "connected" as const,
        capabilities: [],
      },
    };
    const grokBottom = {
      ...sharedThread,
      id: "grok-bottom",
      title: "Grok bottom pin",
      source: "acp:grok" as const,
      pinnedRank: "3072",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          pinnedThreadsDirectory([
            "codex:codex-top",
            "remote:peer-laptop:acp:grok:grok-middle",
            "acp:grok:grok-bottom",
          ]),
        ]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:codex-top"
        threads={[codexTop, grokMiddle, grokBottom]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
        onSetThreadPin={async () => undefined}
      />,
    );

    const remoteRow = screen
      .getByRole("button", { name: /Grok middle pin/i })
      .closest(".thread-row-shell") as HTMLElement;
    await act(async () => {
      fireEvent.click(
        remoteRow.querySelector(".thread-row__overflow-button") as HTMLButtonElement,
      );
    });

    const moveUp = await screen.findByRole("menuitem", { name: /Move Up/i });
    const moveDown = await screen.findByRole("menuitem", {
      name: /Move Down/i,
    });
    expect(moveUp).toBeEnabled();
    expect(moveDown).toBeEnabled();

    await act(async () => {
      fireEvent.click(moveUp);
    });
    expect(onReorderThreadPins).toHaveBeenCalledWith([
      "remote:peer-laptop:acp:grok:grok-middle",
      "codex:codex-top",
      "acp:grok:grok-bottom",
    ], { key: "remote:peer-laptop:acp:grok:grok-middle", direction: "up" });
  });

  it("invokes the reorder IPC on Cmd+Shift+ArrowDown on a focused pinned thread row", async () => {
    // Locks the unified shortcut. The thread reorder shortcut
    // used to be plain Cmd+Arrow; it now matches the directory
    // reorder shortcut (Cmd+Shift+Arrow). A plain Cmd+Arrow
    // press should NOT trigger a reorder anymore.
    const onReorderThreadPins = vi.fn(async () => undefined);
    const pinnedTop = {
      ...sharedThread,
      id: "thread-top",
      title: "Top pinned",
      pinnedRank: "1024",
    };
    const pinnedBottom = {
      ...sharedThread,
      id: "thread-bottom",
      title: "Bottom pinned",
      pinnedRank: "2048",
    };

    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={[
          pinnedThreadsDirectory(["codex:thread-top", "codex:thread-bottom"]),
        ]}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-top"
        threads={[pinnedTop, pinnedBottom]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onReorderThreadPins={onReorderThreadPins}
        onSelectThread={() => undefined}
        onSetThreadPin={async () => undefined}
      />,
    );

    const topButton = screen.getByRole("button", { name: /Top pinned/i });

    // Old shortcut (Cmd alone) → must NOT fire.
    await act(async () => {
      fireEvent.keyDown(topButton, { key: "ArrowDown", metaKey: true });
    });
    expect(onReorderThreadPins).not.toHaveBeenCalled();

    // New shortcut (Cmd + Shift) → fires the reorder, swapping
    // the top thread with the bottom one.
    await act(async () => {
      fireEvent.keyDown(topButton, {
        key: "ArrowDown",
        metaKey: true,
        shiftKey: true,
      });
    });
    expect(onReorderThreadPins).toHaveBeenCalledWith([], { key: `codex:${pinnedTop.id}`, direction: "down" });
  });
});

it("marks an unloaded directory through owner membership rather than a visible row allowlist", async () => {
  const onMarkDirectoriesSeen = vi.fn(async () => undefined);
  const onMarkThreadsSeen = vi.fn(async () => undefined);
  const directory: NavigationDirectorySummary = { key: "directory:/unloaded", kind: "directory", label: "Unloaded project",
    path: "/unloaded", threadKeys: [], needsAttentionCount: 0 };
  render(<Sidebar backends={[]} browseMode="directories" directories={[directory]} inboxThreads={[]} threads={[]}
    loading={false} onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
    onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined}
    onMarkDirectoriesSeen={onMarkDirectoriesSeen} onMarkThreadsSeen={onMarkThreadsSeen} />);
  const summary = screen.getAllByRole("button", { name: "Unloaded project" }).find((button) => button.hasAttribute("aria-expanded"));
  expect(summary).toBeDefined();
  fireEvent.contextMenu(summary!, { clientX: 48, clientY: 64 });
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark Read" }));
  });
  expect(onMarkDirectoriesSeen).toHaveBeenCalledWith([directory.key]);
  expect(onMarkThreadsSeen).not.toHaveBeenCalled();
});

describe("Sidebar menus from the keyboard", () => {
  const renderThreadSidebar = (overrides: {
    threads?: NavigationThreadSummary[];
    onSetThreadPin?: (
      thread: NavigationThreadSummary,
      pinned: boolean,
    ) => Promise<void>;
  } = {}) =>
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={overrides.threads ?? [sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={overrides.threads ?? [sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onRenameThread={async () => undefined}
        onMarkThreadsSeen={async () => undefined}
        onSetThreadPin={overrides.onSetThreadPin ?? (async () => undefined)}
      />,
    );

  // Document order across every item role, as the menu's arrow keys see it.
  const enabledItems = (menu: HTMLElement): HTMLElement[] =>
    [...menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]',
    )].filter((item) => !item.hasAttribute("disabled"));

  /** Focus a ⋮ button and press it, as Enter or Space would. */
  const openThreadActions = (
    actions = screen.getByRole("button", { name: "Open thread actions" }),
  ): HTMLElement => {
    // A row card a Tab opened closes as focus leaves its row.
    act(() => actions.focus());
    act(() => actions.click());
    return actions;
  };

  it("opens the thread actions menu on its first item and marks ⋮ expanded", () => {
    renderThreadSidebar();
    const actions = screen.getByRole("button", { name: "Open thread actions" });
    expect(actions).toHaveAttribute("aria-haspopup", "menu");
    expect(actions).toHaveAttribute("aria-expanded", "false");

    openThreadActions();
    const menu = screen.getByRole("menu");
    expect(actions).toHaveAttribute("aria-expanded", "true");
    expect(enabledItems(menu)[0]).toHaveFocus();
  });

  it("steps through the thread actions with the arrows, Home and End", () => {
    renderThreadSidebar();
    openThreadActions();
    const items = enabledItems(screen.getByRole("menu"));
    expect(items.length).toBeGreaterThan(2);

    pressKey("ArrowDown");
    expect(items[1]).toHaveFocus();
    pressKey("End");
    expect(items[items.length - 1]).toHaveFocus();
    pressKey("ArrowDown");
    expect(items[0]).toHaveFocus();
    pressKey("ArrowUp");
    expect(items[items.length - 1]).toHaveFocus();
    pressKey("Home");
    expect(items[0]).toHaveFocus();
  });

  it("closes the thread actions on Escape and returns focus to ⋮", () => {
    const windowListener = vi.fn();
    renderThreadSidebar();
    const actions = openThreadActions();
    pressKey("ArrowDown");

    window.addEventListener("keydown", windowListener);
    const event = pressEscape();
    window.removeEventListener("keydown", windowListener);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(actions).toHaveFocus();
    expect(actions).toHaveAttribute("aria-expanded", "false");
    // The thread find bar closes on an Escape that reaches window unclaimed.
    expect(event.defaultPrevented).toBe(true);
    expect(windowListener).not.toHaveBeenCalled();
  });

  it("closes the thread actions on Tab and moves on from ⋮", () => {
    // No metadata chips: ⋮ ends the title line, and the chip flow below it
    // comes next in the tab order. Without chips the stop after the first
    // row's ⋮ is the next row, and the copy chips' focus tooltips stay out
    // of a test about the menu.
    const chipless = { ...sharedThread, gitBranch: undefined, linkedDirectories: [] };
    renderThreadSidebar({
      threads: [
        chipless,
        { ...chipless, id: "thread-2", title: "Second cleanup" },
      ],
    });
    // The first row's ⋮, so the stop after it is the next row. The menu
    // renders after the whole list, so a Tab that carried on from the menu
    // would land somewhere else.
    const stops = documentTabStops();
    const actions = screen
      .getAllByRole("button", { name: "Open thread actions" })
      .sort((a, b) => stops.indexOf(a) - stops.indexOf(b))[0]!;
    const at = stops.indexOf(actions);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(stops.length - 1);

    openThreadActions(actions);
    pressTab();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(stops[at + 1]);

    openThreadActions(actions);
    pressTab({ shift: true });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(stops[at - 1]);
  });

  it("keeps the menu open on a pin toggle and returns focus to ⋮ on Return", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderThreadSidebar({ onSetThreadPin });
    const actions = openThreadActions();
    const pin = screen.getByRole("menuitemcheckbox", { name: "Pinned" });
    expect(pin).toHaveAttribute("aria-checked", "false");
    // Bounded: a menu that ignores the arrows must fail here, not hang.
    for (let i = 0; i < 20 && document.activeElement !== pin; i++) {
      pressKey("ArrowDown");
    }
    expect(pin).toHaveFocus();

    // A checkable item toggles in place, so both checks can be set. A pin
    // moves a Created row into the Pinned group, so the list reveals the
    // write's result once it settles.
    await act(async () => pin.click());
    expect(onSetThreadPin).toHaveBeenCalledWith(
      expect.objectContaining({ id: sharedThread.id }),
      true,
    );
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // Return closes rather than toggling the check back.
    pressKey("Enter");
    expect(onSetThreadPin).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(actions).toHaveFocus();
  });

  it("returns focus to the right-clicked row when its menu closes", () => {
    renderThreadSidebar();
    const row = screen.getByRole("button", { name: /^Cross-project cleanup/ });
    // A right-click focuses the row before `contextmenu` fires.
    row.focus();
    fireEvent.contextMenu(row, { clientX: 12, clientY: 34 });
    expect(enabledItems(screen.getByRole("menu"))[0]).toHaveFocus();
    // ⋮ reports its row's menu however it was opened.
    expect(
      screen.getByRole("button", { name: "Open thread actions" }),
    ).toHaveAttribute("aria-expanded", "true");

    pressEscape();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(row).toHaveFocus();
  });

  const profile = (
    name: string,
    active: boolean,
  ): DesktopPwrAgentProfileSummary => ({
    name,
    displayName: name,
    active,
    default: false,
    profileDir: `/home/example/.pwragent/profiles/${name}`,
    showInMenu: true,
    canDelete: false,
    codexProfile: {
      name,
      displayName: name,
      codexHome: `/home/example/.codex/profiles/${name}`,
      source: "directory",
      exists: true,
      selected: true,
      hasAuthFile: true,
      hasConfigFile: true,
    },
  });

  const renderProfileSidebar = (profiles: DesktopPwrAgentProfileSummary[]) =>
    render(
      <Sidebar
        backends={backends}
        activeProfile="work"
        profiles={profiles}
        browseMode="recents"
        directories={directories}
        inboxThreads={[]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey={undefined}
        threads={[]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onOpenProfile={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

  it("opens the profile menu on the first profile it can open", () => {
    renderProfileSidebar([
      profile("work", true),
      profile("personal", false),
      profile("studio", false),
    ]);
    const trigger = screen.getByRole("button", {
      name: /^Open PwrAgent profile menu: /,
    });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    act(() => trigger.focus());
    act(() => trigger.click());
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    // The current profile is disabled, so the walk starts after it.
    expect(screen.getByRole("menuitem", { name: /^personal/ })).toHaveFocus();
    pressKey("ArrowDown");
    expect(screen.getByRole("menuitem", { name: /^studio/ })).toHaveFocus();

    pressEscape();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("holds focus on a profile menu whose only profile is the current one", () => {
    renderProfileSidebar([profile("work", true)]);
    const trigger = screen.getByRole("button", {
      name: /^Open PwrAgent profile menu: /,
    });
    act(() => trigger.focus());
    act(() => trigger.click());
    const menu = screen.getByRole("menu");
    expect(menu).toHaveFocus();

    pressTab();
    expect(menu).not.toBeInTheDocument();
    const stops = documentTabStops();
    const at = stops.indexOf(trigger);
    expect(document.activeElement).toBe(stops[(at + 1) % stops.length]);
  });

  it("keeps one menu open at a time", () => {
    render(
      <Sidebar
        backends={backends}
        activeProfile="work"
        profiles={[profile("work", true), profile("personal", false)]}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onOpenProfile={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: /^Open PwrAgent profile menu: /,
    });
    // Both triggers stop their click, so neither reaches the other menu's
    // outside-click listener.
    act(() => trigger.focus());
    act(() => trigger.click());
    const actions = openThreadActions();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(actions).toHaveAttribute("aria-expanded", "true");

    act(() => trigger.focus());
    act(() => trigger.click());
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(actions).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("returns focus to the PR chip after the detach dialog closes", () => {
    try {
      window.localStorage.removeItem("pwragent.detachPrWarning.dismissed");
    } catch {
      // The warning shows when storage is unavailable too.
    }
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[pullRequestThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[pullRequestThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onDetachPullRequest={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );
    const chip = screen.getByRole("button", {
      name: "Open ExampleOrg/ExampleApp#202 (ready for review · checks passing) in browser",
    });
    act(() => chip.focus());
    fireEvent.contextMenu(chip, { clientX: 48, clientY: 64 });
    const detach = screen.getByRole("menuitem", { name: "Detach Pull Request" });
    for (let i = 0; i < 20 && document.activeElement !== detach; i++) {
      pressKey("ArrowDown");
    }
    expect(detach).toHaveFocus();

    // The dialog's opener is this item, which the menu removes as it closes.
    // The PR chip's menu leaves ⋮ collapsed, so nothing marks the chip as the
    // trigger either.
    act(() => detach.click());
    expect(
      screen.getByRole("dialog", { name: "Detach pull request?" }),
    ).toBeInTheDocument();
    pressEscape();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(chip).toHaveFocus();
  });

  function renderRowMenu(
    thread: NavigationThreadSummary,
    onDetachPullRequest: (thread: NavigationThreadSummary, pr: PrSummary) => Promise<void>,
    clickY?: number,
  ) {
    try {
      window.localStorage.removeItem("pwragent.detachPrWarning.dismissed");
    } catch {
      // The warning shows when storage is unavailable too.
    }
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[thread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[thread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onDetachPullRequest={onDetachPullRequest}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );
    if (clickY === undefined) {
      fireEvent.click(screen.getByRole("button", { name: "Open thread actions" }));
    } else {
      fireEvent.contextMenu(screen.getByText(thread.title), { clientX: 48, clientY: clickY });
    }
  }

  const longPrList = Array.from({ length: 19 }, (_, index) => {
    const number = 202 + index;
    return { ...pullRequestThread.prs![0]!, number, url: `https://github.com/ExampleOrg/ExampleApp/pull/${number}` };
  });
  const compactPrThread: NavigationPresentedThread = {
    ...pullRequestThread, prs: longPrList.slice(0, 16), prsTruncated: true, prCount: 19,
  };

  it("moves a row menu above the pointer when loaded PR actions increase its height", async () => {
    const response = Promise.withResolvers<NavigationSelectedDetailResponse>();
    const read = vi.fn((_request: NavigationSelectedDetailRequest) => response.promise);
    Object.defineProperty(window, "pwragent", {
      configurable: true, value: { getNavigationSelectedDetail: read },
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const hasBulkAction = this.textContent?.includes("Detach All Pull Requests");
      return new DOMRect(0, 0, 168, hasBulkAction ? 180 : 50);
    });

    const clickY = window.innerHeight - 90;
    renderRowMenu(compactPrThread, vi.fn(async () => undefined), clickY);
    const menu = screen.getByRole("menu");
    expect(menu).toHaveStyle({ top: `${clickY}px` });
    const ref = read.mock.lastCall![0].ref;
    await act(async () => response.resolve({
      protocol: 2, ref, revision: "complete", readiness: "ready", identity: "present",
      collectionPage: { name: "prs", values: { prs: longPrList }, revision: "complete", complete: true },
    }));
    expect(within(menu).getByRole("menuitem", { name: "Detach All Pull Requests" })).toBeVisible();
    expect(menu).toHaveStyle({ top: `${clickY - 184}px` });
  });

  it("lets a navigation-only peer copy a preview URL without offering bulk actions", async () => {
    const remote: NavigationPresentedThread = {
      ...compactPrThread,
      federation: {
        instanceLabel: "peer", peerStatus: "connected", capabilities: ["thread_navigation"],
        ref: { backend: "codex", threadId: compactPrThread.id, target: { scope: "remote", instanceId: "peer" } },
      },
    };
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", { configurable: true, value: {
      copyText, getNavigationSelectedDetail: vi.fn().mockRejectedValue(new Error("Missing thread_detail grant.")),
    } });
    renderRowMenu(remote, vi.fn(async () => undefined));
    const copy = await screen.findByRole("menuitem", { name: "Copy Pull Request URL" });
    await clickElement(copy);
    const individual = screen.getByRole("menuitem", { name: /#217.*copy URL/ });
    expect(screen.queryByRole("menuitem", { name: /^Copy All/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Detach All Pull Requests" })).toBeNull();
    await clickElement(individual);
    expect(copyText).toHaveBeenCalledExactlyOnceWith(longPrList[15]!.url);
  });

  it("offers the row menu's Detach Pull Request for a thread with one PR", () => {
    const detach = vi.fn(async () => undefined);
    renderRowMenu(pullRequestThread, detach);
    act(() => screen.getByRole("menuitem", { name: "Detach Pull Request #202" }).click());
    expect(screen.getByRole("dialog", { name: "Detach pull request?" })).toBeInTheDocument();
    act(() => screen.getByRole("button", { name: "Detach PR" }).click());
    expect(detach).toHaveBeenCalledWith(pullRequestThread, pullRequestThread.prs![0]);
  });

  it("detaches every PR from the row menu after one confirmation, one at a time", async () => {
    const prs = [202, 203, 204].map((number) => ({
      ...pullRequestThread.prs![0]!,
      number,
      url: `https://github.com/ExampleOrg/ExampleApp/pull/${number}`,
    }));
    const thread = { ...pullRequestThread, prs };
    // Each detach rewrites the thread's PR list on its owner, so the next
    // must not start until the last has finished.
    const pending: Array<() => void> = [];
    const detach = vi.fn(() => new Promise<void>((resolve) => pending.push(resolve)));
    renderRowMenu(thread, detach);
    expect(screen.queryByRole("menuitem", { name: /^Detach Pull Request #/ })).toBeNull();
    act(() => screen.getByRole("menuitem", { name: "Detach All Pull Requests" }).click());

    const dialog = screen.getByRole("dialog", { name: "Detach 3 pull requests?" });
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "ExampleOrg/ExampleApp#202",
      "ExampleOrg/ExampleApp#203",
      "ExampleOrg/ExampleApp#204",
    ]);
    act(() => within(dialog).getByRole("button", { name: "Detach 3 PRs" }).click());

    for (const [index, pr] of prs.entries()) {
      expect(detach).toHaveBeenCalledTimes(index + 1);
      expect(detach).toHaveBeenLastCalledWith(thread, pr);
      await act(async () => {
        pending.shift()!();
      });
    }
    expect(detach).toHaveBeenCalledTimes(3);
  });
});

it("reveals an added project's selected folder after its descriptor arrives and keeps composer focus", async () => {
  const { scrollIntoView, restore } = withMockScrollIntoView();
  const addedDirectory = {
    key: "directory:/repos/libuv", kind: "directory" as const,
    label: "libuv", path: "/repos/libuv",
  };
  const props = {
    backends, directories, inboxThreads: [sharedThread], loading: false,
    threads: [sharedThread], onBrowseModeChange: () => undefined,
    onCreateThread: async () => undefined, onOpenLaunchpad: async () => undefined,
    onSelectThread: () => undefined,
  };
  try {
    const { container, rerender } = render(<>
      <input aria-label="New thread message" />
      <Sidebar {...props} browseMode="directories" />
    </>);
    const composer = screen.getByRole("textbox", { name: "New thread message" });
    composer.focus();
    fireEvent.pointerOver(container.querySelector("[data-hover-stable-row]")!, { pointerType: "mouse" });
    rerender(<>
      <input aria-label="New thread message" />
      <Sidebar {...props} browseMode="directories"
        selectedItemKey={`launchpad:${addedDirectory.key}`} revealSelectedThreadRequest={1} />
    </>);
    expect(scrollIntoView).not.toHaveBeenCalled();
    rerender(<>
      <input aria-label="New thread message" />
      <Sidebar {...props} directories={[...directories, addedDirectory]} browseMode="directories"
        selectedItemKey={`launchpad:${addedDirectory.key}`} revealSelectedThreadRequest={1} />
    </>);
    await waitFor(() => {
      const header = screen.getByRole("button", { name: "libuv" });
      expect(header).toHaveAttribute("aria-expanded", "true");
      expect(header).toHaveClass("is-selected");
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(header.closest(".directory-row"));
    });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(composer).toHaveFocus();
  } finally {
    restore();
  }
});

it("opens a project launchpad from the palette and reveals its folder without taking focus", async () => {
  const { scrollIntoView, restore } = withMockScrollIntoView();
  const onOpenLaunchpad = vi.fn(async () => undefined);
  const onBrowseModeChange = vi.fn();
  const onThreadJumpOpenChange = vi.fn();
  const props = {
    backends, directories: [...directories, {
      ...directories[0]!, key: "directory:/repos/PwrSnap", label: "PwrSnap", path: "/repos/PwrSnap",
    }], inboxThreads: [sharedThread], loading: false,
    threads: [sharedThread], onBrowseModeChange, onCreateThread: async () => undefined,
    onOpenLaunchpad, onSelectThread: () => undefined, onThreadJumpOpenChange,
  };
  // Stands in for the launchpad composer, which focuses itself as it opens.
  // The reveal lands a frame later and must leave the caret there.
  const view = (sidebarProps: Partial<Parameters<typeof Sidebar>[0]>) => (
    <>
      <input aria-label="New thread message" />
      <Sidebar {...props} browseMode="directories" {...sidebarProps} />
    </>
  );
  const projectHeader = (label: string): HTMLElement | undefined =>
    [...document.querySelectorAll<HTMLElement>(".directory-row__summary")]
      .find((header) => header.textContent?.includes(label));
  try {
    const { rerender } = render(view({ browseMode: "inbox", threadJumpOpen: true }));
    const composer = screen.getByRole("textbox", { name: "New thread message" });
    const input = screen.getByRole("combobox", { name: "Jump to thread or project" });
    fireEvent.change(input, { target: { value: "PwrAgent" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenLaunchpad).toHaveBeenCalledWith(expect.objectContaining({ key: directories[0]!.key }));
    expect(onBrowseModeChange).toHaveBeenCalledWith("directories");
    expect(onThreadJumpOpenChange).toHaveBeenCalledWith(false);
    rerender(view({ threadJumpOpen: false, selectedItemKey: `launchpad:${directories[0]!.key}` }));
    composer.focus();
    await waitFor(() => {
      const header = projectHeader(directories[0]!.label);
      expect(header).toHaveAttribute("aria-expanded", "true");
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(header?.closest(".directory-row"));
    });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(composer).toHaveFocus();

    // Visit another project, then return to the already expanded first one.
    // Its sticky header may be visible while its threads are above the viewport;
    // the normal-flow section must remain the scroll target on repeated jumps.
    for (const project of [props.directories[1]!, props.directories[0]!]) {
      rerender(view({ threadJumpOpen: true }));
      const search = screen.getByRole("combobox", { name: "Jump to thread or project" });
      fireEvent.change(search, { target: { value: project.label } });
      fireEvent.keyDown(search, { key: "Enter" });
      scrollIntoView.mockClear();
      rerender(view({ threadJumpOpen: false, selectedItemKey: `launchpad:${project.key}` }));
      composer.focus();
      await waitFor(() => {
        const header = projectHeader(project.label);
        expect(header).toHaveAttribute("aria-expanded", "true");
        expect(scrollIntoView.mock.contexts.at(-1)).toBe(header?.closest(".directory-row"));
      });
      expect(composer).toHaveFocus();
    }
  } finally {
    restore();
  }
});

describe("Sidebar thread shortcuts", () => {
  const secondThread = {
    ...sharedThread,
    id: "thread-2",
    title: "Second thread",
    updatedAt: sharedThread.updatedAt - 1000,
  };

  function renderShortcutSidebar(props: Partial<ComponentProps<typeof Sidebar>> = {}) {
    return render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread, secondThread]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread, secondThread]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        {...props}
      />,
    );
  }

  // No desktop bridge: the platform is unknown, so Windows/Linux defaults
  // apply and CmdOrCtrl accepts either ⌘ or Ctrl.
  const press = (target: EventTarget, init: KeyboardEventInit) => {
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  };
  // A command the shortcut runs reveals its result once its promise settles.
  const pressAndSettle = async (target: EventTarget, init: KeyboardEventInit) => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  };

  it.each([
    ["threads.settle", "settle", true],
    ["threads.subthread_same_worktree", "subthread", "same-worktree"],
    ["threads.subthread_new_worktree", "subthread", "new-worktree"],
    ["threads.fork_same_worktree", "fork", "same-worktree"],
    ["threads.fork_new_worktree", "fork", "new-worktree"],
    ["threads.unlink_from_parent", "unlink", undefined],
  ] as const)("dispatches %s after a binding is set", async (action, handler, argument) => {
    const { _resetKeybindingsStoreForTests } = await import("../../../lib/keybindings-store");
    const handlers = {
      settle: vi.fn(async () => undefined),
      subthread: vi.fn(async () => undefined),
      fork: vi.fn(async () => undefined),
      unlink: vi.fn(async () => undefined),
    };
    const thread = action === "threads.unlink_from_parent"
      ? { ...sharedThread, parentThreadId: secondThread.id }
      : sharedThread;
    const readThreadWorktreeAvailability = vi.fn(async () => ({ available: true, thread }));
    renderShortcutSidebar({
      backends: [{ ...backends[0]!, capabilities: { ...backends[0]!.capabilities, forkThread: true } }],
      threads: [thread, secondThread],
      inboxThreads: [thread, secondThread],
      readThreadWorktreeAvailability,
      onSetThreadSettled: handlers.settle,
      onCreateSubthread: handlers.subthread,
      onForkThread: handlers.fork,
      onSetThreadParent: handlers.unlink,
    });
    const chord = { key: "F8", code: "F8" };
    await pressAndSettle(document.body, chord);
    expect(handlers[handler]).not.toHaveBeenCalled();

    try {
      act(() => _resetKeybindingsStoreForTests({
        overrides: { [action]: ["F8"] },
        filePath: "/tmp/keybindings.toml",
      }));
      if (argument === "new-worktree") {
        readThreadWorktreeAvailability.mockResolvedValueOnce({ available: false, thread });
        await pressAndSettle(document.body, chord);
        expect(handlers[handler]).not.toHaveBeenCalled();
      }
      await pressAndSettle(document.body, chord);
      expect(handlers[handler]).toHaveBeenCalledExactlyOnceWith(thread, argument);
    } finally {
      act(() => _resetKeybindingsStoreForTests());
    }
  });

  it("shows each new thread action's chord on its context-menu row", async () => {
    const { _resetKeybindingsStoreForTests } = await import("../../../lib/keybindings-store");
    const thread = { ...sharedThread, parentThreadId: secondThread.id };
    const rows = [
      ["threads.settle", "F5", /^Settle$/],
      ["threads.subthread_same_worktree", "F6", /^Sub-thread in (Same Worktree|This Directory)$/],
      ["threads.subthread_new_worktree", "F7", /^Sub-thread in New Worktree$/],
      ["threads.fork_same_worktree", "F8", /^Fork (into Same Worktree|in This Directory)$/],
      ["threads.fork_new_worktree", "F9", /^Fork into New Worktree$/],
      ["threads.unlink_from_parent", "F10", /^Unlink from Parent$/],
    ] as const;
    try {
      act(() => _resetKeybindingsStoreForTests({
        overrides: Object.fromEntries(rows.map(([action, key]) => [action, [key]])),
        filePath: "/tmp/keybindings.toml",
      }));
      renderShortcutSidebar({
        backends: [{ ...backends[0]!, capabilities: { ...backends[0]!.capabilities, forkThread: true } }],
        threads: [thread, secondThread],
        inboxThreads: [thread, secondThread],
        readThreadWorktreeAvailability: async () => ({ available: true, thread }),
        onSetThreadSettled: async () => undefined,
        onCreateSubthread: async () => undefined,
        onForkThread: async () => undefined,
        onSetThreadParent: async () => undefined,
      });
      const row = screen.getByRole("button", { name: new RegExp(sharedThread.title) })
        .closest(".thread-row-shell") as HTMLElement;
      fireEvent.click(row.querySelector(".thread-row__overflow-button") as HTMLButtonElement);
      await screen.findAllByRole("menuitem", { name: /New Worktree/ });
      await waitFor(() => {
        expect(screen.getAllByRole("menuitem", { name: /New Worktree/ })
          .every((item) => !(item as HTMLButtonElement).disabled)).toBe(true);
      });
      for (const [, key, label] of rows) {
        const item = screen.getAllByRole("menuitem").find((candidate) => label.test(menuItemLabel(candidate)));
        expect(item, String(label)).toBeDefined();
        expect(item).toHaveAttribute("aria-keyshortcuts", key);
        expect(item!.querySelector(".thread-context-menu__shortcut")).toHaveTextContent(key);
      }
    } finally {
      act(() => _resetKeybindingsStoreForTests());
    }
  });

  // Differential model: a bound shortcut does exactly what the thread's own
  // context-menu row would do, and nothing when the menu offers no such row.
  // Scope: the main window (no federation window), one thread at a time.
  describe("thread action shortcuts agree with the context menu", () => {
    const CHORDS = [
      ["threads.settle", "F5"],
      ["threads.subthread_same_worktree", "F6"],
      ["threads.subthread_new_worktree", "F7"],
      ["threads.fork_same_worktree", "F8"],
      ["threads.fork_new_worktree", "F9"],
      ["threads.unlink_from_parent", "F10"],
    ] as const;
    type Action = (typeof CHORDS)[number][0];
    // What a menu row's click does, keyed by the label it shows.
    const MENU_ROWS: Record<string, [Action, string | boolean]> = {
      "Settle": ["threads.settle", true],
      "Sub-thread in Same Worktree": ["threads.subthread_same_worktree", "same-worktree"],
      "Sub-thread in This Directory": ["threads.subthread_same_worktree", "local"],
      "Sub-thread in New Worktree": ["threads.subthread_new_worktree", "new-worktree"],
      "Fork into Same Worktree": ["threads.fork_same_worktree", "same-worktree"],
      "Fork in This Directory": ["threads.fork_same_worktree", "local"],
      "Fork into New Worktree": ["threads.fork_new_worktree", "new-worktree"],
      "Unlink from Parent": ["threads.unlink_from_parent", "unlinked"],
    };
    const ROUTED_CAPABILITIES = [
      "environment_actions",
      "launchpad_metadata",
      "thread_navigation",
      "turn_control",
      THREAD_SETTLE_FEDERATION_CAPABILITY,
    ] as const;

    type Scenario = {
      source: "codex" | "claude";
      forkCapable: boolean;
      directory: "worktree" | "local" | "local-no-path" | "none";
      child: boolean;
      settle: "open" | "settled" | "settled-pinned" | "parent-settled";
      busy: boolean;
      federation?: { connected: boolean; capabilities: string[] };
      handlers: { settle: boolean; subthread: boolean; fork: boolean; unlink: boolean };
      worktree: "available" | "unavailable" | "rejects";
    };
    const scenario: fc.Arbitrary<Scenario> = fc.record({
      source: fc.constantFrom("codex" as const, "claude" as const),
      forkCapable: fc.boolean(),
      directory: fc.constantFrom("worktree" as const, "local" as const, "local-no-path" as const, "none" as const),
      child: fc.boolean(),
      settle: fc.constantFrom("open" as const, "settled" as const, "settled-pinned" as const, "parent-settled" as const),
      busy: fc.boolean(),
      federation: fc.option(fc.record({
        connected: fc.boolean(),
        capabilities: fc.subarray([...ROUTED_CAPABILITIES]),
      }), { nil: undefined }),
      handlers: fc.record({ settle: fc.boolean(), subthread: fc.boolean(), fork: fc.boolean(), unlink: fc.boolean() }),
      worktree: fc.constantFrom("available" as const, "unavailable" as const, "rejects" as const),
    });

    const linkedDirectories = (directory: Scenario["directory"]): NavigationThreadSummary["linkedDirectories"] => {
      switch (directory) {
        case "worktree":
          return sharedThread.linkedDirectories;
        case "local":
          return [{ id: "dir-local", label: "PwrAgent", path: "/Users/fixture-user/pwrdrvr/PwrAgent", kind: "local" }];
        case "local-no-path":
          return [{ id: "dir-local", label: "PwrAgent", path: "", kind: "local" }];
        case "none":
          return [];
      }
    };

    async function replay(input: Scenario): Promise<void> {
      const { _resetKeybindingsStoreForTests } = await import("../../../lib/keybindings-store");
      const parent: NavigationThreadSummary = {
        ...secondThread,
        subthreadsCollapsed: false,
        ...(input.child && input.settle === "parent-settled" ? { settledAt: 10 } : {}),
      };
      const thread: NavigationThreadSummary = {
        ...sharedThread,
        source: input.source,
        linkedDirectories: linkedDirectories(input.directory),
        ...(input.child ? { parentThreadId: parent.id } : {}),
        ...(input.settle === "settled" || input.settle === "settled-pinned" ? { settledAt: 10 } : {}),
        ...(input.settle === "settled-pinned" && !input.child ? { pinnedRank: "a0" } : {}),
        ...(input.busy ? { threadStatus: "active" as const } : {}),
        ...(input.federation
          ? {
              federation: {
                instanceLabel: "Peer",
                peerStatus: input.federation.connected ? "connected" as const : "disconnected" as const,
                capabilities: input.federation.capabilities as FederationCapability[],
                ref: { backend: "codex" as const, threadId: sharedThread.id, target: { scope: "remote" as const, instanceId: "peer" } },
              },
            }
          : {}),
      };
      const calls: Array<[Action | "settle" | "subthread" | "fork" | "unlink", unknown]> = [];
      const record = (kind: "settle" | "subthread" | "fork" | "unlink") =>
        vi.fn(async (_thread: NavigationThreadSummary, argument?: unknown): Promise<undefined> => {
          calls.push([kind, kind === "unlink" ? "unlinked" : argument]);
          return undefined;
        });
      try {
        act(() => _resetKeybindingsStoreForTests({
          overrides: Object.fromEntries(CHORDS.map(([action, key]) => [action, [key]])),
          filePath: "/tmp/keybindings.toml",
        }));
        // Directories, with the project and its Settled tray open, so a
        // settled thread still has a row to open the menu from. A peer's
        // thread joins no local project, so it is read from Recents.
        const project: NavigationDirectorySummary = {
          ...directories[0]!,
          threadKeys: [thread, parent].map(threadSummaryIdentityKey),
          settledCollapsed: false,
        };
        renderShortcutSidebar({
          browseMode: input.federation ? "recents" : "directories",
          directories: [project],
          backends: backends.map((backend) => ({
            ...backend,
            capabilities: { ...backend.capabilities, forkThread: input.forkCapable },
          })),
          threads: [thread, parent],
          inboxThreads: [thread, parent],
          selectedItemKey: threadSummaryIdentityKey(thread),
          readThreadWorktreeAvailability: async () => {
            if (input.worktree === "rejects") throw new Error("owner unreachable");
            return { available: input.worktree === "available", thread };
          },
          ...(input.handlers.settle ? { onSetThreadSettled: record("settle") } : {}),
          ...(input.handlers.subthread ? { onCreateSubthread: record("subthread") } : {}),
          ...(input.handlers.fork ? { onForkThread: record("fork") } : {}),
          ...(input.handlers.unlink ? { onSetThreadParent: record("unlink") } : {}),
        });
        // The open thread's project starts expanded.
        const button = screen.queryByRole("button", { name: new RegExp(sharedThread.title) });
        // A peer's settled thread has no row in Recents.
        fc.pre(button !== null);
        fireEvent.click(button!.closest(".thread-row-shell")!.querySelector(".thread-row__overflow-button")!);
        const menu = await screen.findByRole("menu");
        // The New Worktree rows wait on the owner's worktree check.
        await waitFor(() => {
          expect(within(menu).queryAllByRole("menuitem", { name: /New (Worktree|Workspace)/ })
            .filter((item) => (item as HTMLButtonElement).disabled)).toEqual([]);
        });
        const offered: Partial<Record<Action, string | boolean>> = {};
        for (const item of within(menu).getAllByRole("menuitem")) {
          const row = MENU_ROWS[menuItemLabel(item)];
          if (row && item.getAttribute("aria-disabled") !== "true" && !(item as HTMLButtonElement).disabled) {
            offered[row[0]] = row[1];
          }
        }
        await act(async () => {
          fireEvent.keyDown(menu, { key: "Escape" });
        });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

        const pressed: Partial<Record<Action, unknown>> = {};
        for (const [action, key] of CHORDS) {
          calls.length = 0;
          await pressAndSettle(document.body, { key, code: key });
          if (calls.length > 0) pressed[action] = calls.length === 1 ? calls[0]![1] : calls;
        }
        expect({ scenario: input, pressed }).toEqual({ scenario: input, pressed: offered });
      } finally {
        cleanup();
        act(() => _resetKeybindingsStoreForTests());
      }
    }

    const plain: Scenario = {
      source: "codex",
      forkCapable: false,
      directory: "worktree",
      child: false,
      settle: "open",
      busy: false,
      handlers: { settle: true, subthread: true, fork: false, unlink: false },
      worktree: "available",
    };
    // Each case below failed against one broken variant of the shortcut's own
    // gate (the parts the menu does not share).
    it("leaves a working thread unsettled, as the menu refuses it", () =>
      replay({ ...plain, busy: true }));
    it("leaves a thread in a settled parent's tray alone", () =>
      replay({ ...plain, child: true, settle: "parent-settled" }));
    it("does not settle a thread that is already settled", () =>
      replay({ ...plain, settle: "settled" }));
    it("makes no new worktree when the owner says it cannot", () =>
      replay({ ...plain, worktree: "unavailable" }));

    it("for generated thread states", async () => {
      await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
    });
  });

  it("renames the open thread in its row from the Rename shortcut", () => {
    const onRenameThread = vi.fn(async () => undefined);
    renderShortcutSidebar({ onRenameThread });

    press(document.body, { key: "F2", code: "F2" });

    const input = screen.getByRole("textbox", { name: "Thread name" });
    expect(input).toHaveFocus();
    expect(input.closest("[data-thread-key]")).toHaveAttribute("data-thread-key", "codex:thread-1");
    fireEvent.change(input, { target: { value: "Renamed by key" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRenameThread).toHaveBeenCalledWith(sharedThread, "Renamed by key");
  });

  it("renames on double-click and saves when the field loses focus", () => {
    const onRenameThread = vi.fn(async () => undefined);
    renderShortcutSidebar({ onRenameThread });

    fireEvent.doubleClick(screen.getByRole("button", { name: "Second thread" }));
    const input = screen.getByRole("textbox", { name: "Thread name" });
    fireEvent.change(input, { target: { value: "Saved on blur" } });
    fireEvent.blur(input);

    expect(onRenameThread).toHaveBeenCalledWith(secondThread, "Saved on blur");
  });

  it("acts on the focused row rather than the open thread", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderShortcutSidebar({ onSetThreadPin });

    const secondRow = screen.getByRole("button", { name: "Second thread" });
    secondRow.focus();
    await pressAndSettle(secondRow, { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });

    expect(onSetThreadPin).toHaveBeenCalledTimes(1);
    expect(onSetThreadPin).toHaveBeenCalledWith(secondThread, true);
  });

  it("archives the open thread, opens the next row, and reports it for Undo", async () => {
    const archived = [{ backend: "codex" as const, threadId: "thread-1", remote: false }];
    const onArchiveThread = vi.fn(async () => archived);
    const onThreadsArchived = vi.fn();
    renderShortcutSidebar({ onArchiveThread, onThreadsArchived });

    press(document.body, { key: "Backspace", code: "Backspace", ctrlKey: true, shiftKey: true });

    expect(onArchiveThread).toHaveBeenCalledWith(sharedThread, {
      nextSelectionKey: "codex:thread-2",
    });
    await waitFor(() => expect(onThreadsArchived).toHaveBeenCalledWith(archived, {
      title: "Cross-project cleanup",
      reopenKey: "codex:thread-1",
    }));
  });

  it.each(["", "Keep this unsent draft"])(
    "archives once from the real focused prompt editor without changing draft %j",
    async (draft) => {
      const onArchiveThread = vi.fn(async () => undefined);
      renderShortcutSidebar({ onArchiveThread });
      const onChange = vi.fn();
      render(<form className="composer">
        <ComposerTiptapInput id="reply" label="Reply" value={draft} skillTokens={[]}
          placeholder="Ask anything" onChange={onChange} />
      </form>);
      const field = screen.getByRole("textbox", { name: "Reply" });
      expect(field).toHaveAttribute("contenteditable", "true");
      // jsdom does not implement this browser property on contenteditables.
      Object.defineProperty(field, "isContentEditable", { value: true });
      const editor = (field as HTMLElement & { editor: Editor }).editor;
      act(() => {
        editor.commands.setTextSelection(1);
        field.focus();
      });
      expect(field).toHaveFocus();
      const documentBefore = editor.getJSON();
      const selectionBefore = editor.state.selection.toJSON();
      // Real Chromium Backspace carries keyCode 8. ProseMirror's native
      // deletion guard consumes it at the start of a block, even with Shift.
      press(field, { key: "Backspace", code: "Backspace", keyCode: 8,
        ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(onArchiveThread).toHaveBeenCalledTimes(1));
      expect(onArchiveThread).toHaveBeenCalledWith(sharedThread, {
        nextSelectionKey: "codex:thread-2",
      });
      expect(editor.getJSON()).toEqual(documentBefore);
      expect(editor.state.selection.toJSON()).toEqual(selectionBefore);
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it.each(["inert", "unsupported"])(
    "does not consume focused composer archive when the action is %s",
    (guard) => {
      const onArchiveThread = vi.fn(async () => undefined);
      renderShortcutSidebar({
        onArchiveThread,
        inert: guard === "inert",
        ...(guard === "unsupported" ? {
          backends: backends.map((backend) => ({
            ...backend, capabilities: { ...backend.capabilities, archiveThread: false },
          })),
        } : {}),
      });
      render(<form className="composer"><textarea aria-label="Guarded prompt" /></form>);
      const field = screen.getByRole("textbox", { name: "Guarded prompt" });
      field.focus();
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true,
        key: "Backspace", code: "Backspace", keyCode: 8, ctrlKey: true, shiftKey: true });
      act(() => field.dispatchEvent(event));
      expect(onArchiveThread).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    },
  );

  it.each([
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
  ])("leaves focused editor events alone for %j", (flags) => {
    const onArchiveThread = vi.fn(async () => undefined);
    renderShortcutSidebar({ onArchiveThread });
    render(<form className="composer">
      <ComposerTiptapInput id="reply" label="Reply" value="" skillTokens={[]}
        placeholder="Ask anything" onChange={() => undefined} />
    </form>);
    const field = screen.getByRole("textbox", { name: "Reply" });
    Object.defineProperty(field, "isContentEditable", { value: true });
    field.focus();
    press(field, { key: "Backspace", code: "Backspace", keyCode: 8,
      ctrlKey: true, shiftKey: true, ...flags });
    expect(onArchiveThread).not.toHaveBeenCalled();
  });

  it.each(["search", "rename", "dialog", "terminal"])(
    "does not capture archive from a %s field",
    (context) => {
      const onArchiveThread = vi.fn(async () => undefined);
      renderShortcutSidebar({ onArchiveThread });
      const host = document.createElement("div");
      if (context === "dialog") {
        host.className = "composer";
        host.setAttribute("role", "dialog");
      }
      if (context === "terminal") host.className = "xterm";
      const field = document.createElement("textarea");
      host.append(field);
      document.body.append(host);
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true,
        key: "Backspace", code: "Backspace", keyCode: 8, ctrlKey: true, shiftKey: true });
      try {
        field.focus();
        act(() => field.dispatchEvent(event));
        expect(onArchiveThread).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(false);
      } finally {
        host.remove();
      }
    },
  );

  it("keeps a rebound text-deletion chord in the focused editor", async () => {
    const { _resetKeybindingsStoreForTests } = await import("../../../lib/keybindings-store");
    _resetKeybindingsStoreForTests({
      overrides: { "threads.archive": ["CmdOrCtrl+Backspace"] },
      filePath: "/tmp/keybindings.toml",
    });
    try {
      const onArchiveThread = vi.fn(async () => undefined);
      renderShortcutSidebar({ onArchiveThread });
      render(<form className="composer">
        <ComposerTiptapInput id="reply" label="Reply" value="Keep editing" skillTokens={[]}
          placeholder="Ask anything" onChange={() => undefined} />
      </form>);
      const field = screen.getByRole("textbox", { name: "Reply" });
      Object.defineProperty(field, "isContentEditable", { value: true });
      field.focus();
      press(field, { key: "Backspace", code: "Backspace", keyCode: 8, ctrlKey: true });
      expect(onArchiveThread).not.toHaveBeenCalled();
      await pressAndSettle(document.body, { key: "Backspace", code: "Backspace", keyCode: 8, ctrlKey: true });
      expect(onArchiveThread).toHaveBeenCalledTimes(1);
    } finally {
      act(() => _resetKeybindingsStoreForTests());
    }
  });

  it("leaves text fields other than the composer alone", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderShortcutSidebar({ onSetThreadPin });
    const field = document.createElement("input");
    document.body.append(field);
    try {
      field.focus();
      press(field, { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
      expect(onSetThreadPin).not.toHaveBeenCalled();
    } finally {
      field.remove();
    }
  });

  it("fires from the composer, where the chord cannot edit text", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderShortcutSidebar({ onSetThreadPin });
    const composer = document.createElement("form");
    composer.className = "composer";
    const field = document.createElement("textarea");
    composer.append(field);
    document.body.append(composer);
    try {
      field.focus();
      await pressAndSettle(field, { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
      expect(onSetThreadPin).toHaveBeenCalledWith(sharedThread, true);
    } finally {
      composer.remove();
    }
  });

  // Binds Mark Unread / Read to the macOS default and renders a focused reply
  // field. jsdom has no platform, so ProseMirror's Mod is Ctrl here; the
  // chord pressed with Ctrl meets the same Mod-U binding ⌘ does on macOS.
  async function withMarkReadInComposer(
    sidebarProps: Partial<ComponentProps<typeof Sidebar>>,
    run: (field: HTMLElement) => Promise<void> | void,
  ): Promise<void> {
    const { _resetKeybindingsStoreForTests } = await import("../../../lib/keybindings-store");
    _resetKeybindingsStoreForTests({
      overrides: { "threads.toggle_unread": ["CmdOrCtrl+Shift+U"] },
      filePath: "/tmp/keybindings.toml",
    });
    try {
      renderShortcutSidebar(sidebarProps);
      render(<form className="composer">
        <ComposerTiptapInput id="reply" label="Reply" value="Draft" skillTokens={[]}
          placeholder="Ask anything" onChange={() => undefined} />
      </form>);
      const field = screen.getByRole("textbox", { name: "Reply" });
      Object.defineProperty(field, "isContentEditable", { value: true });
      field.focus();
      await run(field);
    } finally {
      act(() => _resetKeybindingsStoreForTests());
    }
  }
  const markReadChord = { key: "U", code: "KeyU", keyCode: 85, ctrlKey: true, shiftKey: true };

  it("marks the open thread read from the composer, where the editor also binds the chord", async () => {
    // Attention keeps an opened thread unread, so Mark Read is pressed with
    // focus in the reply. The composer binds Mod-U to block native underline,
    // and ProseMirror retries a shifted letter without Shift, so the editor
    // took ⇧⌘U first.
    const onMarkThreadsSeen = vi.fn(async () => undefined);
    await withMarkReadInComposer({ browseMode: "attention", onMarkThreadsSeen }, async (field) => {
      await pressAndSettle(field, markReadChord);
    });
    expect(onMarkThreadsSeen).toHaveBeenCalledTimes(1);
    expect(onMarkThreadsSeen).toHaveBeenCalledWith([sharedThread]);
  });

  it("leaves the editor its chord when there is no thread to act on", async () => {
    const onMarkThreadsSeen = vi.fn(async () => undefined);
    await withMarkReadInComposer({ selectedItemKey: undefined, onMarkThreadsSeen }, (field) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...markReadChord });
      act(() => { field.dispatchEvent(event); });
      // Unhandled, the chord stays with editing: the composer's Mod-U claims it.
      expect(event.defaultPrevented).toBe(true);
    });
    expect(onMarkThreadsSeen).not.toHaveBeenCalled();
  });

  it("marks the focused unread row read in Attention", async () => {
    stubMacPlatform();
    const onMarkThreadsSeen = vi.fn(async () => undefined);
    const onMarkThreadUnread = vi.fn(async () => undefined);
    renderShortcutSidebar({
      browseMode: "attention",
      selectedItemKey: undefined,
      onMarkThreadsSeen,
      onMarkThreadUnread,
    });
    const row = screen.getByRole("button", { name: "Cross-project cleanup" });
    row.focus();
    await pressAndSettle(row, { key: "U", code: "KeyU", keyCode: 85, metaKey: true, shiftKey: true });
    expect(onMarkThreadsSeen).toHaveBeenCalledWith([sharedThread]);
    expect(onMarkThreadUnread).not.toHaveBeenCalled();
  });

  it("does nothing while Settings covers the window", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderShortcutSidebar({ onSetThreadPin, inert: true });
    press(document.body, { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
    expect(onSetThreadPin).not.toHaveBeenCalled();
  });

  it("follows a rebound chord", async () => {
    const { _resetKeybindingsStoreForTests } = await import("../../../lib/keybindings-store");
    _resetKeybindingsStoreForTests({
      overrides: { "threads.toggle_pin": ["Alt+P"] },
      filePath: "/tmp/keybindings.toml",
    });
    try {
      const onSetThreadPin = vi.fn(async () => undefined);
      renderShortcutSidebar({ onSetThreadPin });
      press(document.body, { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
      expect(onSetThreadPin).not.toHaveBeenCalled();
      await pressAndSettle(document.body, { key: "π", code: "KeyP", altKey: true });
      expect(onSetThreadPin).toHaveBeenCalledWith(sharedThread, true);
    } finally {
      act(() => _resetKeybindingsStoreForTests());
    }
  });
});

describe("Sidebar archive shortcut on a focused row", () => {
  it("moves focus to the row that takes its place", async () => {
    const second = { ...sharedThread, id: "thread-2", title: "Second thread", updatedAt: sharedThread.updatedAt - 1000 };
    const third = { ...sharedThread, id: "thread-3", title: "Third thread", updatedAt: sharedThread.updatedAt - 2000 };
    const onArchiveThread = vi.fn(async () => undefined);
    render(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={directories}
        inboxThreads={[sharedThread, second, third]}
        loading={false}
        creatingThread={undefined}
        selectedItemKey="codex:thread-1"
        threads={[sharedThread, second, third]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onArchiveThread={onArchiveThread}
      />,
    );

    const secondRow = screen.getByRole("button", { name: "Second thread" });
    secondRow.focus();
    act(() => {
      secondRow.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Backspace",
        code: "Backspace",
        ctrlKey: true,
        shiftKey: true,
      }));
    });

    // A focused row that is not the open thread: no new selection.
    expect(onArchiveThread).toHaveBeenCalledWith(second);
    await waitFor(() => expect(screen.getByRole("button", { name: "Third thread" })).toHaveFocus());
  });
});

describe("⌘K jump keeps the lens", () => {
  const runningThread = {
    ...sharedThread,
    id: "jump-running",
    title: "Running thread",
    threadStatus: "active" as const,
    inbox: { inInbox: false },
  };
  const quietThread = {
    ...sharedThread,
    id: "jump-quiet",
    title: "Quiet thread",
    inbox: { inInbox: false },
  };
  const jumpThreads = [runningThread, quietThread];

  // Plays App: a pick selects the thread and asks for a reveal; the lens
  // changes only when a tab (or a project pick) asks for it.
  function JumpHarness(props: {
    onBrowseModeChange: (mode: string) => void;
    onRevealSelectedThreadComplete?: (request: number) => void;
    initialBrowseMode?: "attention" | "inbox";
    threads?: NavigationThreadSummary[];
    /** A pick App never selects, as a remote pick whose pin never lands. */
    unselectableJumpId?: string;
  }) {
    const threads = props.threads ?? jumpThreads;
    const [browseMode, setBrowseMode] = useState<"attention" | "drafts" | "inbox" | "recents" | "directories">(
      props.initialBrowseMode ?? "attention",
    );
    const [selectedItemKey, setSelectedItemKey] = useState<string>();
    const [threadJumpOpen, setThreadJumpOpen] = useState(false);
    const [revealRequest, setRevealRequest] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setThreadJumpOpen(true)}>Open jump</button>
        <Sidebar
          backends={backends}
          browseMode={browseMode}
          directories={directories}
          draftThreadKeys={{}}
          inboxThreads={threads}
          loading={false}
          revealSelectedThreadRequest={revealRequest}
          selectedItemKey={selectedItemKey}
          threadJumpOpen={threadJumpOpen}
          threads={threads}
          onBrowseModeChange={(mode) => {
            props.onBrowseModeChange(mode);
            setBrowseMode(mode);
          }}
          onCreateThread={async () => undefined}
          onJumpToThread={(thread) => {
            if (thread.id === props.unselectableJumpId) return;
            setSelectedItemKey(threadSummaryIdentityKey(thread));
            setRevealRequest((request) => request + 1);
          }}
          onOpenLaunchpad={async () => undefined}
          onRevealSelectedThreadComplete={props.onRevealSelectedThreadComplete}
          onSelectThread={(thread) => setSelectedItemKey(threadSummaryIdentityKey(thread))}
          onThreadJumpOpenChange={setThreadJumpOpen}
        />
      </>
    );
  }

  const jumpTo = (query: string): void => {
    fireEvent.click(screen.getByRole("button", { name: "Open jump" }));
    const input = screen.getByRole("combobox", { name: "Jump to thread or project" });
    fireEvent.change(input, { target: { value: query } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  const visitingList = (label: string): HTMLElement | null =>
    screen.queryByRole("list", { name: label });
  const lensRowTitles = (): string[] =>
    [...document.querySelectorAll<HTMLElement>(".sidebar .thread-row__title")]
      .map((title) => title.textContent ?? "");

  it("gives a thread outside Attention a visiting row instead of changing the lens", async () => {
    const { restore } = withMockScrollIntoView();
    const onBrowseModeChange = vi.fn();
    const onRevealSelectedThreadComplete = vi.fn();
    try {
      render(<JumpHarness onBrowseModeChange={onBrowseModeChange}
        onRevealSelectedThreadComplete={onRevealSelectedThreadComplete} />);
      expect(lensRowTitles()).toEqual(["Running thread"]);

      jumpTo("Quiet");

      expect(onBrowseModeChange).not.toHaveBeenCalled();
      const visiting = visitingList("Not in Attention");
      expect(visiting).not.toBeNull();
      const row = within(visiting!).getByRole("button", { name: "Quiet thread" });
      expect(threadCard(row)).toHaveClass("is-selected");
      // After the queue's rows, so no queue row moved to make room.
      expect(lensRowTitles()).toEqual(["Running thread", "Quiet thread"]);
      // The visiting row completes the reveal, which is what ends a ⌘B peek.
      await waitFor(() => expect(onRevealSelectedThreadComplete).toHaveBeenCalledWith(1));

      // Leaving the thread ends the visit.
      fireEvent.click(screen.getByRole("button", { name: "Running thread" }));
      expect(visitingList("Not in Attention")).toBeNull();
      expect(lensRowTitles()).toEqual(["Running thread"]);
    } finally {
      restore();
    }
  });

  it("selects a thread already in the lens in place", () => {
    const onBrowseModeChange = vi.fn();
    render(<JumpHarness onBrowseModeChange={onBrowseModeChange} />);

    jumpTo("Running");

    expect(onBrowseModeChange).not.toHaveBeenCalled();
    expect(visitingList("Not in Attention")).toBeNull();
    expect(threadCard(screen.getByRole("button", { name: "Running thread" }))).toHaveClass("is-selected");
  });

  it("relabels the visit for the next lens, and Directories needs none", () => {
    const onBrowseModeChange = vi.fn();
    render(<JumpHarness onBrowseModeChange={onBrowseModeChange} />);
    jumpTo("Quiet");
    const tablist = screen.getByRole("tablist", { name: "Thread lenses" });

    fireEvent.click(within(tablist).getByRole("tab", { name: /^Drafts/ }));
    expect(visitingList("Not in Drafts")).not.toBeNull();
    expect(visitingList("Not in Attention")).toBeNull();

    // Updated holds every thread, so this one has its own row there.
    fireEvent.click(within(tablist).getByRole("tab", { name: "Updated" }));
    expect(visitingList("Further down")).toBeNull();
    expect(threadCard(screen.getByRole("button", { name: "Quiet thread" }))).toHaveClass("is-selected");

    fireEvent.click(within(tablist).getByRole("tab", { name: "Directories" }));
    expect(document.querySelector(".sidebar-visiting")).toBeNull();
  });

  it("says a thread past the loaded page of Updated is further down", () => {
    const now = Date.now();
    const recent = Array.from({ length: 10 }, (_, index) => ({
      ...quietThread, id: `recent-${index}`, title: `Recent thread ${index}`, updatedAt: now - index,
    }));
    const old = { ...quietThread, id: "old", title: "Old notes", updatedAt: now - 1_000_000 };
    render(<JumpHarness onBrowseModeChange={vi.fn()} initialBrowseMode="inbox" threads={[...recent, old]} />);
    expect(screen.queryByRole("button", { name: "Old notes" })).toBeNull();

    jumpTo("Old notes");

    const visiting = visitingList("Further down");
    expect(visiting).not.toBeNull();
    expect(within(visiting!).getByRole("button", { name: "Old notes" })).toBeInTheDocument();
  });

  it("leaves a child under a rendered parent to the reveal", () => {
    // The running parent is in Attention with its tray closed; its idle child
    // is not a member, so no Attention page carries it.
    const parent = { ...runningThread, title: "Parent thread", subthreadsCollapsed: true };
    const child = { ...quietThread, title: "Child thread",
      parentThreadId: parent.id, parentThreadBackend: parent.source };
    render(<JumpHarness onBrowseModeChange={vi.fn()} threads={[parent, child]} />);
    expect(lensRowTitles()).toEqual(["Parent thread"]);

    jumpTo("Child thread");

    // The sidebar's reveal opens the parent's tray, where the child lands. A
    // visiting row in the meantime would flash at the end of the list.
    expect(document.querySelector(".sidebar-visiting")).toBeNull();
  });

  it("gives a sub-thread past its open parent's loaded tray a row", () => {
    const parent = { ...quietThread, id: "big-parent", title: "Big parent" };
    const children = Array.from({ length: 11 }, (_, index) => ({ ...quietThread,
      id: `kid-${index}`, title: `Sub-thread number ${index}`,
      parentThreadId: parent.id, parentThreadBackend: parent.source, updatedAt: parent.updatedAt - 1 - index }));
    render(<JumpHarness onBrowseModeChange={vi.fn()} initialBrowseMode="inbox" threads={[parent, ...children]} />);
    expect(screen.queryByRole("button", { name: "Sub-thread number 10" })).toBeNull();

    jumpTo("Sub-thread number 10");

    // The tray is open and its page has loaded without the thread, so no
    // reveal is coming: the row goes after the list, where the thread is.
    const visiting = visitingList("Further down");
    expect(visiting).not.toBeNull();
    expect(within(visiting!).getByRole("button", { name: "Sub-thread number 10" })).toBeInTheDocument();
  });

  // Both leave a jump recorded for a thread that is not selected. Reaching that
  // thread later by an ordinary click must not bring a visiting row with it.
  it.each([
    ["a repeat jump to the same thread", false],
    ["a jump that never selects its thread", true],
  ])("ends %s at the next selection", (_label, neverLands) => {
    render(<JumpHarness onBrowseModeChange={vi.fn()}
      unselectableJumpId={neverLands ? quietThread.id : undefined} />);
    jumpTo("Quiet");
    if (!neverLands) jumpTo("Quiet");
    fireEvent.click(screen.getByRole("button", { name: "Running thread" }));

    const tablist = screen.getByRole("tablist", { name: "Thread lenses" });
    fireEvent.click(within(tablist).getByRole("tab", { name: "Updated" }));
    fireEvent.click(screen.getByRole("button", { name: "Quiet thread" }));
    fireEvent.click(within(tablist).getByRole("tab", { name: /^Attention/ }));

    expect(document.querySelector(".sidebar-visiting")).toBeNull();
  });

  it("gives no visiting row to a selection that did not come from a jump", () => {
    render(
      <Sidebar
        backends={backends}
        browseMode="attention"
        directories={directories}
        inboxThreads={jumpThreads}
        loading={false}
        selectedItemKey={threadSummaryIdentityKey(quietThread)}
        threads={jumpThreads}
        onBrowseModeChange={vi.fn()}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={vi.fn()}
      />,
    );
    expect(document.querySelector(".sidebar-visiting")).toBeNull();
    expect(lensRowTitles()).toEqual(["Running thread"]);
  });
});


describe("Sidebar row owner provider capabilities", () => {
  const capable = (kind: BackendSummary["kind"]): BackendSummary => ({
    ...backends[0]!, kind,
    capabilities: { ...backends[0]!.capabilities, forkThread: true },
  });
  const local = { ...sharedThread, title: "Viewer thread" };
  const remote: NavigationThreadSummary = {
    ...sharedThread, id: "owner-thread", title: "Owner thread", source: "acp:grok", pinnedRank: "1024",
    federation: {
      ref: { backend: "acp:grok", threadId: "owner-thread", target: { scope: "remote", instanceId: "owner" } },
      instanceLabel: "Owner", peerStatus: "connected", capabilities: ["thread_navigation", "turn_control"],
    },
  };
  function view(overrides: Partial<ComponentProps<typeof Sidebar>> = {}) {
    return <Sidebar backends={[capable("codex")]}
      remoteBackends={new Map([["owner", [capable("acp:grok")]]])}
      browseMode="recents" directories={directories} threads={[local, remote]} loading={false}
      selectedItemKey={threadSummaryIdentityKey(local)}
      onBrowseModeChange={() => undefined} onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined} onSelectThread={() => undefined}
      onRenameThread={async () => undefined} onArchiveThread={async () => undefined}
      onForkThread={async () => undefined} {...overrides} />;
  }
  const mutationItems = ["Rename Thread", "Archive Thread", "Fork into Same Worktree"];

  it.each(["acp:grok", "codex"] as const)("offers management actions for %s installed only on the row owner", (kind) => {
    const row = { ...remote, source: kind,
      federation: { ...remote.federation!, ref: { ...remote.federation!.ref, backend: kind } } };
    render(view({ backends: [], threads: [row], remoteBackends: new Map([["owner", [capable(kind)]]]) }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Owner thread(?:,|$)/ }));
    for (const name of mutationItems.slice(0, kind === "codex" ? 3 : 2)) {
      expect(screen.getByRole("menuitem", { name })).toBeInTheDocument();
    }
  });

  it.each(["missing", "unavailable", "unsupported", "pending", "disconnected", "no turn control"]
    .flatMap((reason) => (["acp:grok", "codex"] as const).map((kind) => ({ reason, kind }))))(
    "does not borrow viewer $kind capabilities when the owner is $reason", ({ reason, kind }) => {
      const ownerBackend = capable(kind);
      if (reason === "unavailable") ownerBackend.available = false;
      if (reason === "unsupported") ownerBackend.capabilities = {
        ...ownerBackend.capabilities, renameThread: false, archiveThread: false, forkThread: false,
      };
      const row: NavigationThreadSummary = { ...remote, source: kind, federation: { ...remote.federation!,
        ref: { ...remote.federation!.ref, backend: kind },
        ...(reason === "disconnected" ? { peerStatus: "disconnected" as const } : {}),
        ...(reason === "no turn control" ? { capabilities: ["thread_navigation"] } : {}),
      } };
      render(view({ backends: [capable(kind)], threads: [row],
        remoteBackends: reason === "pending" ? undefined : new Map([["owner", reason === "missing" ? [] : [ownerBackend]]]),
      }));
      fireEvent.contextMenu(screen.getByRole("button", { name: new RegExp(`^${row.title}(?:,|$)`) }));
      for (const name of mutationItems) expect(screen.queryByRole("menuitem", { name })).not.toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      const button = screen.getByRole("button", { name: new RegExp(`^${row.title}(?:,|$)`) });
      button.focus();
      fireEvent.keyDown(button, { key: "F2", code: "F2" });
      expect(screen.queryByRole("textbox", { name: "Thread name" })).not.toBeInTheDocument();
      fireEvent.doubleClick(button);
      expect(screen.queryByRole("textbox", { name: "Thread name" })).not.toBeInTheDocument();
    },
  );

  it("uses the window owner's catalog for rows in a federation window", () => {
    Object.defineProperty(window, "__pwragentFederationTarget", {
      configurable: true, value: remote.federation!.ref.target,
    });
    render(view({ backends: [capable("acp:grok")], remoteBackends: undefined, threads: [remote] }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Owner thread(?:,|$)/ }));
    expect(screen.getByRole("menuitem", { name: "Rename Thread" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Archive Thread" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.doubleClick(screen.getByRole("button", { name: /^Owner thread(?:,|$)/ }));
    expect(screen.getByRole("textbox", { name: "Thread name" })).toHaveValue(remote.title);
  });

  it.each(["menu", "keyboard", "double-click"])("renames inline through the owner from %s", (path) => {
    const onRenameThread = vi.fn(async () => undefined);
    render(view({ onRenameThread }));
    const button = screen.getByRole("button", { name: /^Owner thread(?:,|$)/ });
    if (path === "menu") {
      fireEvent.contextMenu(button);
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename Thread" }));
    } else if (path === "keyboard") {
      button.focus();
      fireEvent.keyDown(button, { key: "F2", code: "F2" });
    } else fireEvent.doubleClick(button);
    const input = screen.getByRole("textbox", { name: "Thread name" });
    expect(input.closest("[data-thread-key]")).toHaveAttribute("data-thread-key", threadSummaryIdentityKey(remote));
    fireEvent.change(input, { target: { value: "Owner renamed" } });
    if (path === "double-click") fireEvent.blur(input);
    else fireEvent.keyDown(input, { key: "Enter" });
    expect(onRenameThread).toHaveBeenCalledWith(remote, "Owner renamed");
  });

  it("keeps local row actions when the selected remote owner lacks the local provider", () => {
    render(view({ selectedItemKey: threadSummaryIdentityKey(remote) }));
    fireEvent.contextMenu(screen.getByRole("button", { name: local.title }));
    for (const name of mutationItems) expect(screen.getByRole("menuitem", { name })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.doubleClick(screen.getByRole("button", { name: local.title }));
    expect(screen.getByRole("textbox", { name: "Thread name" })).toHaveValue(local.title);
  });

  it.each(["menu", "keyboard"])("filters mixed-owner bulk archives through each provider and turn control from %s", async (path) => {
    const onArchiveThread = vi.fn(async (_thread: NavigationThreadSummary) => undefined);
    const blocked: NavigationThreadSummary = { ...remote, id: "blocked", title: "Blocked owner", pinnedRank: "2048",
      federation: { ...remote.federation!, ref: { ...remote.federation!.ref, threadId: "blocked",
        target: { scope: "remote", instanceId: "blocked-owner" } }, capabilities: ["thread_navigation"] } };
    const offline: NavigationThreadSummary = { ...blocked, id: "offline", title: "Offline owner", pinnedRank: "3072",
      federation: { ...blocked.federation!, ref: { ...blocked.federation!.ref, threadId: "offline" },
        peerStatus: "disconnected", capabilities: ["turn_control"] } };
    render(view({ threads: [local, remote, blocked, offline], onArchiveThread,
      remoteBackends: new Map([["owner", [capable("acp:grok")]], ["blocked-owner", [capable("acp:grok")]]]),
    }));
    const localButton = screen.getByRole("button", { name: local.title });
    fireEvent.click(localButton);
    for (const row of [remote, blocked, offline]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${row.title}(?:,|$)`) }), { ctrlKey: true, metaKey: true });
    }
    if (path === "menu") {
      fireEvent.contextMenu(localButton);
      await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "Archive 2 Threads" })); });
    } else {
      localButton.focus();
      await act(async () => { fireEvent.keyDown(localButton, {
        key: "Backspace", code: "Backspace", ctrlKey: true, shiftKey: true,
      }); });
    }
    expect(onArchiveThread.mock.calls).toHaveLength(2);
    expect(onArchiveThread.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining([local, remote]));
  });
});
