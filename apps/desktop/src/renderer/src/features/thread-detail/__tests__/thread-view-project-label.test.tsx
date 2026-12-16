import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { pendingThreadStartRows } from "../../navigation/pending-thread-starts";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { useThreadNavigation } from "../../../lib/useThreadNavigation";
import { navigationOwnerApiFixture } from "../../../test/navigation-owner-api-fixture";
import { ThreadView as ThreadViewWithTerminals, type ThreadViewProps } from "../ThreadView";

function ThreadView(props: Omit<ThreadViewProps, "terminals">): ReactElement {
  const terminals = useIntegratedTerminals(props.desktopApi);
  return <ThreadViewWithTerminals {...props} terminals={terminals} />;
}

const baseProps: Omit<ThreadViewProps, "terminals"> = {
  addOptimisticUserMessage: () => "optimistic-1",
  backends: [],
  clearPendingRequest: () => undefined,
  composerDisabled: true,
  loading: false,
  loadingMore: false,
  messageCount: 0,
  onLoadOlder: async () => undefined,
  removeOptimisticMessage: () => undefined,
  skills: [],
  transcriptEntries: [],
};

function thread(id: string, label: string): NavigationThreadSummary {
  return {
    id, source: "codex", title: `Thread ${id}`, titleSource: "explicit",
    updatedAt: id === "first" ? 2 : 1,
    linkedDirectories: [{ id: `project-${label}`, kind: "local", label, path: `/repo/${label}` }],
    inbox: { inInbox: true },
  };
}

function directory(label: string): NavigationDirectorySummary {
  return {
    key: `directory:/repo/${label}`, kind: "directory", label, path: `/repo/${label}`,
    threadKeys: [], needsAttentionCount: 0,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows a read-only starting transcript and setup output for a to-do start", () => {
  const [creation] = pendingThreadStartRows([{
    start: { startId: "start-1", backend: "codex", submittedAt: 1000, title: "Review the import", prompt: "Check the fixture." },
    setupProgress: { directoryKey: "start-1", environmentId: "fixtures", environmentName: "Fixtures",
      command: "echo ready", startedAt: 1000, status: "running", output: "Fixture ready" },
  }], undefined);
  render(<ThreadView {...baseProps} pendingThreadStart={creation} />);
  expect(screen.getByRole("article", { name: "Submitted message" })).toHaveTextContent("Check the fixture.");
  expect(screen.getByText("Fixture ready")).toBeVisible();
  expect(screen.getByText(/^Starting · /)).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
});

it("shows a worktree start's steps while Git runs, before any setup output", () => {
  vi.spyOn(Date, "now").mockReturnValue(21_820 + 4_000);
  const start = { startId: "start-1", backend: "claude" as const, submittedAt: 21_000, title: "Fix the import",
    prompt: "Fix it.", workMode: "worktree" as const, cwd: "/repo/PwrAgnt" };
  const [creation] = pendingThreadStartRows([{ start, stages: [{ id: "worktree", startedAt: 21_820 }] }], undefined);
  const { rerender } = render(<ThreadView {...baseProps} pendingThreadStart={creation} />);
  const steps = () => within(screen.getByRole("list", { name: "Startup steps" })).getAllByRole("listitem")
    .map((item) => item.textContent);
  expect(steps()).toEqual(["Creating worktree4s"]);
  expect(screen.queryByRole("region", { name: "Preparing transcript" })).toBeNull();

  // The report's timings: Git until 29.208, setup 29.375 for 6.563s, then the provider.
  const [settled] = pendingThreadStartRows([{ start, stages: [
    { id: "worktree", startedAt: 21_820, endedAt: 29_208 },
    { id: "setup", startedAt: 29_375, endedAt: 35_938 },
    { id: "provider", startedAt: 35_939 },
  ] }], undefined);
  vi.spyOn(Date, "now").mockReturnValue(37_000);
  rerender(<ThreadView {...baseProps} pendingThreadStart={settled} />);
  expect(steps()).toEqual(["Created worktree7.3s", "Ran environment setup6.5s", "Starting Claude thread1s"]);
});

it("shows the to-do setup failure after its first turn has started", () => {
  const dismiss = vi.fn();
  render(<ThreadView {...baseProps}
    selectedThread={thread("created", "Catalog")} activeTurnId="turn-1" messageCount={1}
    pendingThreadStartFailure={{ message: "Catalog setup exited 1", phase: "setup", worktreeCleanupAvailable: true }}
    onDismissPendingThreadStartFailure={dismiss}
  />);
  const setup = screen.getByRole("alert", { name: "Env setup failed" });
  fireEvent.click(within(setup).getByRole("button", { name: /env setup failed/i }));
  expect(within(setup).getByText("Catalog setup exited 1")).toBeVisible();
  expect(within(setup).queryByRole("button", { name: "Continue" })).toBeNull();
  fireEvent.click(within(setup).getByRole("button", { name: /dismiss/i }));
  expect(dismiss).toHaveBeenCalledOnce();
});

describe("ThreadView project breadcrumb", () => {
  it.each(["Catalog", "Inventory"])("shows %s immediately while the next thread's owner detail is pending", async (nextLabel) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = thread("first", "Catalog");
    const second = thread("second", nextLabel);
    const ownerApi = navigationOwnerApiFixture({
      readPopulation: async () => ({
        backend: "all", fetchedAt: 1, unchanged: false, threads: [first, second],
        directories: nextLabel === "Catalog" ? [directory("Catalog")] : [directory("Catalog"), directory(nextLabel)],
        inboxThreadKeys: ["codex:first", "codex:second"],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      }),
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const readDetail = vi.fn<NonNullable<typeof ownerApi.getNavigationSelectedDetail>>(async (request, consumer) => {
      if (request.ref.threadId === second.id) await pending;
      return ownerApi.getNavigationSelectedDetail!(request, consumer);
    });
    const api = { ...ownerApi, getNavigationSelectedDetail: readDetail };
    const onReveal = vi.fn<NonNullable<ThreadViewProps["onRevealSelectedProjectInList"]>>();
    function Harness() {
      const navigation = useThreadNavigation(api);
      return (
        <>
          <button onClick={() => navigation.selectThread(second)}>Select second</button>
          <output aria-label="Configuration ready">{String(navigation.selectedThreadConfigurationReady)}</output>
          <ThreadView
            {...baseProps}
            directories={navigation.directories}
            onRevealSelectedProjectInList={onReveal}
            projectThreadActions={{
              onCreateThread: () => undefined,
              federationTargets: [],
              onCreateThreadOnFederationTarget: () => undefined,
            }}
            selectedDirectory={navigation.selectedDirectory}
            selectedThread={navigation.selectedThread}
          />
        </>
      );
    }
    render(<Harness />);
    await waitFor(() => expect(screen.getByLabelText("Configuration ready")).toHaveTextContent("true"));
    expect(within(screen.getByRole("banner")).getByText("Catalog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Select second" }));
    try {
      expect(screen.getByRole("heading", { name: second.title })).toBeInTheDocument();
      expect(screen.getByLabelText("Configuration ready")).toHaveTextContent("false");
      // No waitFor: the breadcrumb must be present before owner detail resolves.
      expect(within(screen.getByRole("banner")).getByText(nextLabel)).toBeInTheDocument();
      if (nextLabel !== "Catalog") {
        expect(within(screen.getByRole("banner")).queryByText("Catalog")).not.toBeInTheDocument();
      }
      // The link and its caret come from the row too, so neither appears a
      // request late and shifts the title.
      expect(within(screen.getByRole("banner")).getByRole("button", {
        name: `New thread in ${nextLabel}`,
      })).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole("banner")).getByRole("button", {
        name: `Show ${nextLabel} in Directories`,
      }));
      expect(onReveal).toHaveBeenCalledWith(
        expect.objectContaining({ key: `directory:/repo/${nextLabel}` }),
      );
    } finally {
      await act(async () => { release(); await pending; });
    }
    await waitFor(() => expect(screen.getByLabelText("Configuration ready")).toHaveTextContent("true"));
    expect(within(screen.getByRole("banner")).getByText(nextLabel)).toBeInTheDocument();
  });

  it.each(["local", "remote"])("shows the primary linked project on the first %s render without a directory summary", (scope) => {
    const selectedThread = thread("first", "Catalog");
    if (scope === "remote") {
      selectedThread.federation = {
        ref: { backend: "codex", threadId: selectedThread.id, target: { scope: "remote", instanceId: "fixture-peer" } },
        instanceLabel: "Fixture peer",
      };
    }
    selectedThread.linkedDirectories.push(...thread("secondary", "Inventory").linkedDirectories);
    render(<ThreadView {...baseProps} selectedThread={selectedThread} />);
    const header = within(screen.getByRole("banner"));
    expect(header.getByText("Catalog")).toBeInTheDocument();
    expect(header.queryByText("Inventory")).not.toBeInTheDocument();
  });

  it("places the owner's worktree image even when an earlier local directory has the same filename", () => {
    const selectedThread = thread("first", "Catalog");
    selectedThread.linkedDirectories.push({
      id: "project-Inventory", kind: "local", label: "Inventory", path: "/repo/Inventory", worktreePath: "/work",
    });
    const text = "![Preview](./shot.png)\n\n[Other](/repo/Catalog/shot.png)";
    const { container } = render(
      <ThreadView
        {...baseProps}
        selectedThread={selectedThread}
        messageCount={1}
        transcriptEntries={[{
          type: "message", id: "preview", role: "assistant", text,
          parts: [
            { type: "text", text },
            { type: "image", url: "pwragent-image://file/work", sourceUrl: "file:///work/shot.png" },
            { type: "image", url: "pwragent-image://file/other", sourceUrl: "file:///repo/Catalog/shot.png" },
          ],
        }]}
      />,
    );
    expect(container.querySelector(".thread-markdown__inline-image img")).toHaveAttribute("src", "pwragent-image://file/work");
    expect(container.querySelector(".transcript-message__image-grid img")).toHaveAttribute("src", "pwragent-image://file/other");
  });

  it("uses the directory summary label when it arrives", () => {
    const selectedThread = thread("first", "Catalog");
    const view = render(<ThreadView {...baseProps} selectedThread={selectedThread} />);
    view.rerender(
      <ThreadView {...baseProps} selectedThread={selectedThread} selectedDirectory={{ ...directory("Catalog"), label: "Catalog service" }} />,
    );
    const header = within(screen.getByRole("banner"));
    expect(header.getByText("Catalog service")).toBeInTheDocument();
    expect(header.queryByText("Catalog")).not.toBeInTheDocument();
  });

  it("clears the project when switching to a directory-less thread", () => {
    const view = render(<ThreadView {...baseProps} selectedThread={thread("first", "Catalog")} selectedDirectory={directory("Catalog")} />);
    view.rerender(<ThreadView {...baseProps} selectedThread={{ ...thread("second", "Inventory"), linkedDirectories: [] }} />);
    expect(screen.getByRole("heading", { name: "Thread second" })).toBeInTheDocument();
    expect(within(screen.getByRole("banner")).queryByText("Catalog")).not.toBeInTheDocument();
    expect(within(screen.getByRole("banner")).queryByText("Inventory")).not.toBeInTheDocument();
  });
});
