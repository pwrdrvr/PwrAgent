import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import {
  type FederationJumpSearchProgress,
  type FederationJumpSearchRequest,
  type NavigationThreadSummary,
  type NavigationQueryPage,
  type NavigationQueryRequest,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { SidebarSearchPopup } from "../SidebarSearchPopup";
import { useModalDialog } from "../../../lib/useModalDialog";
import { pressEscape, pressTab, tabEscapes } from "../../../test/tab-walk";

const jumpSearchRemoteThreads = vi.fn(
  async (
    _request: FederationJumpSearchRequest,
    _onProgress?: (progress: FederationJumpSearchProgress) => void,
  ): Promise<{ results: NavigationThreadSummary[] }> => ({ results: [] }),
);
const readRendererFederationTarget = vi.fn<
  () => { scope: "remote"; instanceId: string } | undefined
>(() => undefined);

const getNavigationQueryPage = vi.fn<(request?: NavigationQueryRequest, consumerId?: string) => Promise<NavigationQueryPage>>();
const releaseNavigationQuery = vi.fn(async () => undefined);
const desktopApi = { jumpSearchRemoteThreads, getNavigationQueryPage, releaseNavigationQuery, platform: "darwin" };
vi.mock("../../../lib/desktop-api", () => ({ getDesktopApi: () => desktopApi }));

vi.mock("../../../lib/federation-window", () => ({
  readRendererFederationTarget: () => readRendererFederationTarget(),
  readRendererFederationLabel: () => "Windows workstation",
}));

function localThread(
  partial: Partial<NavigationThreadSummary>,
): NavigationThreadSummary {
  return {
    id: "local-1",
    title: "Local thread",
    titleSource: "explicit",
    source: "codex",
    inbox: { inInbox: true },
    linkedDirectories: [],
    ...partial,
  } as NavigationThreadSummary;
}

function pr(number: number, repo = "PwrAgent"): PrSummary {
  return {
    provider: "github.com",
    org: "pwrdrvr",
    repo,
    number,
    state: "pending",
    url: `https://github.com/pwrdrvr/${repo}/pull/${number}`,
  };
}

function remoteThread(params: {
  threadId: string;
  title: string;
  instanceId?: string;
  label?: string;
}): NavigationThreadSummary {
  const instanceId = params.instanceId ?? "peer-laptop";
  return {
    id: params.threadId,
    title: params.title,
    titleSource: "derived",
    source: "codex",
    inbox: { inInbox: false },
    linkedDirectories: [],
    federation: {
      ref: buildFederatedThreadRef({
        backend: "codex",
        instanceId,
        threadId: params.threadId,
      }),
      instanceLabel: params.label ?? "Laptop",
      peerStatus: "connected",
      capabilities: [],
    },
  } as NavigationThreadSummary;
}

function recentPage(threads: NavigationThreadSummary[]): NavigationQueryPage {
  return {
    protocol: 2, queryKey: "recent", generation: "generation", ownerEpoch: "owner",
    countsRevision: "counts", counts: { total: threads.length, active: 0, unread: 0, review: 0 },
    coverage: { state: "complete" }, complete: true,
    entries: threads.map((thread, index) => ({
      row: { ...thread, ref: { backend: thread.source, threadId: thread.id }, rowRevision: "revision",
        ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" },
      orderKey: String(index), placement: { kind: "root" },
    })),
  };
}

function resultTitles(): Array<string | null | undefined> {
  return screen.queryAllByRole("row").map((row) => row.querySelector(".jump-palette__row-title")?.textContent);
}

async function settleRemoteSearch(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(250);
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  jumpSearchRemoteThreads.mockClear();
  jumpSearchRemoteThreads.mockResolvedValue({ results: [] });
  readRendererFederationTarget.mockReturnValue(undefined);
  desktopApi.platform = "darwin";
  getNavigationQueryPage.mockReset();
  getNavigationQueryPage.mockResolvedValue({ protocol: 2, queryKey: "search", generation: "generation", ownerEpoch: "owner",
    countsRevision: "counts", counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, entries: [], complete: true });
  releaseNavigationQuery.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("SidebarSearchPopup", () => {
  it("immediately shows the ten latest active threads without floating pins", async () => {
    getNavigationQueryPage.mockImplementation(() => new Promise(() => {}));
    const threads = Array.from({ length: 12 }, (_, index) => localThread({
      id: `thread-${index}`, title: `Thread ${index}`, updatedAt: 1_000 + index,
      createdAt: 2_000 - index, ...(index === 0 ? { pinnedRank: "0" } : {}),
    }));
    render(<SidebarSearchPopup threads={[
      threads[0]!, ...threads, localThread({ id: "undated" }),
      localThread({ id: "archived", archivedAt: 5_000, updatedAt: 5_000 }),
      localThread({ id: "worker", updatedAt: 6_000, codexNativeSubAgent: { parentThreadId: "parent" } }),
    ]} onJumpToThread={vi.fn()} onClose={vi.fn()} />);

    expect(resultTitles()).toEqual(Array.from({ length: 10 }, (_, index) => `Thread ${11 - index}`));
    const input = screen.getByRole("combobox");
    expect(input).toHaveFocus();
    expect(document.getElementById(input.getAttribute("aria-controls")!)).toHaveAttribute("role", "grid");
    const activeCell = document.getElementById(input.getAttribute("aria-activedescendant")!);
    expect(activeCell).toHaveAttribute("role", "gridcell");
    expect(activeCell!.closest('[role="row"]')).toHaveAttribute("aria-selected", "true");
    await act(async () => {});
    expect(jumpSearchRemoteThreads).not.toHaveBeenCalled();
  });

  it("loads recent threads outside the sidebar page and releases the query on close", async () => {
    const offPage = localThread({ id: "off-page", title: "Latest off-page reply", updatedAt: 3_000 });
    getNavigationQueryPage.mockResolvedValue(recentPage([offPage]));
    const select = vi.fn();
    const close = vi.fn();
    const view = render(<SidebarSearchPopup threads={[localThread({ title: "Loaded older thread", updatedAt: 1_000 })]}
      onJumpToThread={select} onClose={close} />);
    await act(async () => {});

    expect(getNavigationQueryPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      inventory: "viewer", consumer: "search", pageSize: 10, query: { kind: "lens", lens: "inbox" },
    }), expect.any(String));
    expect(resultTitles()).toEqual([offPage.title]);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: offPage.id }));
    expect(close).toHaveBeenCalledOnce();
    view.unmount();
    expect(releaseNavigationQuery).toHaveBeenCalledWith(getNavigationQueryPage.mock.calls[0]![1]);
  });

  it("keeps distinct owners and providers, with stable timestamp ties and undated threads last", async () => {
    getNavigationQueryPage.mockImplementation(() => new Promise(() => {}));
    const peer = { ...remoteThread({ threadId: "shared", title: "Latest peer reply" }), updatedAt: 2_000 };
    const selectRemote = vi.fn();
    render(<SidebarSearchPopup threads={[
      localThread({ id: "shared", title: "Codex reply", updatedAt: 1_000 }),
      peer,
      localThread({ id: "undated", title: "Undated thread" }),
      localThread({ id: "shared", source: "claude", title: "Claude reply", updatedAt: 1_000 }),
    ]} onJumpToThread={vi.fn()} onJumpToRemoteThread={selectRemote} onClose={vi.fn()} />);
    expect(resultTitles()).toEqual(["Latest peer reply", "Claude reply", "Codex reply", "Undated thread"]);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(selectRemote).toHaveBeenCalledWith(peer);
    await act(async () => {});
  });

  it("wraps keyboard navigation through all ten recent threads and supports clicking", async () => {
    const threads = Array.from({ length: 10 }, (_, index) => localThread({
      id: `thread-${index}`, title: `Thread ${index}`, updatedAt: 2_000 - index,
    }));
    getNavigationQueryPage.mockResolvedValue(recentPage(threads));
    const select = vi.fn();
    render(<SidebarSearchPopup threads={[]} onJumpToThread={select} onClose={vi.fn()} />);
    await act(async () => {});
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).toHaveBeenLastCalledWith(expect.objectContaining({ id: "thread-9" }));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).toHaveBeenLastCalledWith(expect.objectContaining({ id: "thread-0" }));
    fireEvent.click(screen.getByText("Thread 5"));
    expect(select).toHaveBeenLastCalledWith(expect.objectContaining({ id: "thread-5" }));
  });

  it("restores recent activity after clearing a search and ignores stale history responses", async () => {
    let finishStale!: (page: NavigationQueryPage) => void;
    getNavigationQueryPage.mockImplementationOnce(() => new Promise((resolve) => { finishStale = resolve; }));
    const match = localThread({ id: "match", title: "Search match", updatedAt: 1_000 });
    render(<SidebarSearchPopup threads={[match]} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    await act(async () => {});
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "search" } });
    await settleRemoteSearch();
    let finishFresh!: (page: NavigationQueryPage) => void;
    getNavigationQueryPage.mockImplementationOnce(() => new Promise((resolve) => { finishFresh = resolve; }));
    fireEvent.change(input, { target: { value: "  " } });
    await act(async () => {});
    // The first open's page lands only after the empty query asked again.
    await act(async () => { finishStale(recentPage([localThread({ id: "stale", title: "Stale history", updatedAt: 9_000 })])); });
    expect(resultTitles()).toEqual([match.title]);
    const newest = localThread({ id: "newest", title: "New assistant reply", updatedAt: 4_000 });
    await act(async () => { finishFresh(recentPage([newest, match])); });
    expect(resultTitles()).toEqual([newest.title, match.title]);
    expect(screen.queryByText("Other instances")).not.toBeInTheDocument();
    expect(screen.queryByText("No threads match")).not.toBeInTheDocument();
  });

  it("selects a row on hover only once the pointer moves", async () => {
    const threads = Array.from({ length: 10 }, (_, index) => localThread({
      id: `thread-${index}`, title: `Thread ${index}`, updatedAt: 2_000 - index,
    }));
    getNavigationQueryPage.mockResolvedValue(recentPage(threads));
    const select = vi.fn();
    render(<SidebarSearchPopup threads={[]} onJumpToThread={select} onClose={vi.fn()} />);
    await act(async () => {});
    const row = screen.getByText("Thread 4").closest('[role="row"]')!;
    const selected = (): string | null | undefined => screen.getByRole("row", { selected: true })
      .querySelector(".jump-palette__row-title")?.textContent;

    // Rows that open under a resting pointer get hover events, and Chromium
    // can follow them with a move at the same coordinates.
    fireEvent.mouseOver(row);
    fireEvent.mouseEnter(row);
    fireEvent.mouseMove(row, { clientX: 40, clientY: 80 });
    fireEvent.mouseMove(row, { clientX: 40, clientY: 80 });
    expect(selected()).toBe("Thread 0");
    fireEvent.mouseMove(row, { clientX: 42, clientY: 80 });
    expect(selected()).toBe("Thread 4");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: "thread-4" }));
  });

  it("keeps the picked thread selected when the recent page replaces the loaded rows", async () => {
    let finishRecent!: (page: NavigationQueryPage) => void;
    getNavigationQueryPage.mockImplementationOnce(() => new Promise((resolve) => { finishRecent = resolve; }));
    const [first, second, third] = [3_000, 2_000, 1_000].map((updatedAt, index) =>
      localThread({ id: `loaded-${index}`, title: `Loaded ${index}`, updatedAt }));
    const select = vi.fn();
    render(<SidebarSearchPopup threads={[first!, second!, third!]} onJumpToThread={select} onClose={vi.fn()} />);
    await act(async () => {});
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    const offPage = localThread({ id: "off-page", title: "Newer off-page reply", updatedAt: 5_000 });
    await act(async () => { finishRecent(recentPage([offPage, first!, second!, third!])); });

    expect(resultTitles()).toEqual([offPage.title, first!.title, second!.title, third!.title]);
    expect(screen.getByRole("row", { selected: true })).toHaveTextContent(second!.title);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: second!.id }));
  });

  it("scopes recent activity to the owning instance in a remote window", async () => {
    readRendererFederationTarget.mockReturnValue({ scope: "remote", instanceId: "peer-windows" });
    getNavigationQueryPage.mockResolvedValue(recentPage([localThread({ title: "Remote owner reply" })]));
    render(<SidebarSearchPopup threads={[]} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    await act(async () => {});
    expect(getNavigationQueryPage).toHaveBeenCalledWith(expect.objectContaining({
      inventory: "owner", federationTarget: { scope: "remote", instanceId: "peer-windows" },
      query: { kind: "lens", lens: "inbox" }, pageSize: 10,
    }), expect.any(String));
    expect(resultTitles()).toEqual(["Remote owner reply"]);
    expect(jumpSearchRemoteThreads).not.toHaveBeenCalled();
  });

  it("keeps loaded recent threads available when the activity query fails", async () => {
    getNavigationQueryPage.mockRejectedValue(new Error("Owner unavailable"));
    render(<SidebarSearchPopup threads={[localThread({ title: "Loaded reply", updatedAt: 1_000 })]}
      onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    await act(async () => {});
    expect(resultTitles()).toEqual(["Loaded reply"]);
    expect(screen.getByRole("status")).toHaveTextContent("Recent threads unavailable");
    expect(screen.queryByText("Loading recent threads…")).not.toBeInTheDocument();
  });

  it("leaves no dangling grid references when there are no recent threads", async () => {
    render(<SidebarSearchPopup threads={[]} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    await act(async () => {});
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox")).not.toHaveAttribute("aria-controls");
    expect(screen.getByRole("combobox")).not.toHaveAttribute("aria-activedescendant");
    expect(screen.getByRole("combobox")).toHaveAttribute("aria-expanded", "false");
  });

  it("announces the field as a combobox whose grid popup is open while it has rows", () => {
    getNavigationQueryPage.mockImplementation(() => new Promise(() => {}));
    render(<SidebarSearchPopup threads={[localThread({ title: "Loaded reply", updatedAt: 1_000 })]}
      onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    expect(input).toHaveAttribute("aria-haspopup", "grid");
    expect(input).toHaveAttribute("aria-autocomplete", "list");
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(input).toHaveAttribute("aria-controls", screen.getByRole("grid").id);

    fireEvent.change(input, { target: { value: "zzz no thread matches this" } });
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).not.toHaveAttribute("aria-controls");
    expect(input).not.toHaveAttribute("aria-activedescendant");
  });

  it("finds an unloaded owner match and releases the query when the palette closes", async () => {
    const row = { ...localThread({ id: "off-page", title: "Agent outside the loaded page" }),
      ref: { backend: "codex" as const, threadId: "off-page" }, rowRevision: "revision", ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" as const };
    const empty = await getNavigationQueryPage();
    getNavigationQueryPage.mockClear();
    getNavigationQueryPage.mockResolvedValue({ ...empty, entries: [{ row, orderKey: "one", placement: { kind: "root" } }] });
    const select = vi.fn();
    const view = render(<SidebarSearchPopup threads={[]} onJumpToThread={select} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), { target: { value: "owner persona match" } });
    expect(getNavigationQueryPage).not.toHaveBeenCalled();
    await settleRemoteSearch();
    expect(screen.getByText("Agent outside the loaded page")).toBeInTheDocument();
    expect(getNavigationQueryPage).toHaveBeenCalledWith(expect.objectContaining({ inventory: "owner", pageSize: 8,
      query: { kind: "search", text: "owner persona match" } }), expect.any(String));
    fireEvent.click(screen.getByText("Agent outside the loaded page"));
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: "off-page" }));
    view.unmount();
    expect(releaseNavigationQuery).toHaveBeenCalled();
  });

  it("prints each result's age as the sidebar does, with the full date on hover", async () => {
    const now = new Date(2026, 9, 28, 12, 0).getTime();
    vi.setSystemTime(now);
    const older = now - 40 * 24 * 60 * 60 * 1000;
    const project = { key: "directory:/repos/focus-lab", kind: "directory" as const, label: "focus-lab",
      path: "/repos/focus-lab", latestUpdatedAt: now - 2 * 24 * 60 * 60 * 1000 };
    render(<SidebarSearchPopup
      projects={[project]}
      threads={[
        localThread({ id: "recent", title: "Focus ring fix", updatedAt: now - 60 * 60 * 1000 }),
        localThread({ id: "older", title: "Focus trap audit", updatedAt: older }),
      ]}
      onJumpToProject={vi.fn()} onJumpToThread={vi.fn()} onClose={vi.fn()}
    />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "focus" } });
    await settleRemoteSearch();
    const timeOf = (text: string) =>
      screen.getAllByRole("row").find((row) => row.textContent?.includes(text))
        ?.querySelector(".jump-palette__row-time");
    expect(timeOf("Focus ring fix")).toHaveTextContent(/^1h$/);
    const olderTime = timeOf("Focus trap audit");
    expect(olderTime).toHaveTextContent(
      new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(older),
    );
    // "Sep 18" leaves out the year; the tooltip carries it.
    expect(olderTime).toHaveAttribute("data-tooltip", expect.stringContaining("2026"));
    expect(timeOf("/repos/focus-lab")).toHaveTextContent(/^2d$/);
  });

  it("finds Agent threads by role and marks the result", async () => {
    const threads: NavigationThreadSummary[] = [
      localThread({
        id: "agent-1",
        title: "Housekeeping",
        agent: {
          name: "Jeeves",
          instructions: "Help people decide what to do next.",
          instructionLineCount: 1,
          instructionsTooLong: false,
          updatedAt: 1_000,
        },
      }),
    ];

    render(
      <SidebarSearchPopup
        threads={threads}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "Agent" },
    });

    expect(screen.getByText("Housekeeping")).toBeInTheDocument();
    expect(screen.getByLabelText("Agent thread")).toHaveTextContent("Agent");
    await settleRemoteSearch();
  });

  it("appends debounced remote results below local hits with an instance chip", async () => {
    jumpSearchRemoteThreads.mockResolvedValue({
      results: [remoteThread({ threadId: "r1", title: "Remote fix" })],
    });

    render(
      <SidebarSearchPopup
        threads={[localThread({ title: "Local fix" })]}
        onJumpToThread={vi.fn()}
        onJumpToRemoteThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "fix" },
    });

    // Local hits render instantly; the peer query hasn't fired yet.
    expect(screen.getByText("Local fix")).toBeInTheDocument();
    expect(jumpSearchRemoteThreads).not.toHaveBeenCalled();
    expect(screen.getByText("Searching other instances…")).toBeInTheDocument();

    await settleRemoteSearch();

    expect(jumpSearchRemoteThreads).toHaveBeenCalledWith(
      {
        query: "fix",
        limit: 8,
      },
      expect.any(Function),
    );
    expect(screen.getByText("Other instances")).toBeInTheDocument();
    expect(screen.getByText("Remote fix")).toBeInTheDocument();
    expect(screen.getByLabelText("Runs on Laptop")).toBeInTheDocument();
  });

  it("renders a fast peer result while a slower peer is still pending", async () => {
    let resolveSearch:
      | ((value: { results: NavigationThreadSummary[] }) => void)
      | undefined;
    let publishProgress:
      | ((progress: FederationJumpSearchProgress) => void)
      | undefined;
    const fast = remoteThread({ threadId: "r1", title: "Fast peer fix" });
    jumpSearchRemoteThreads.mockImplementationOnce(
      (_request, onProgress) => {
        publishProgress = onProgress;
        return new Promise((resolve) => {
          resolveSearch = resolve;
        });
      },
    );

    render(
      <SidebarSearchPopup
        threads={[]}
        onJumpToThread={vi.fn()}
        onJumpToRemoteThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "fix" },
    });
    await settleRemoteSearch();

    await act(async () => {
      publishProgress?.({
        results: [fast],
        completedPeerCount: 1,
        totalPeerCount: 2,
        complete: false,
      });
      await Promise.resolve();
    });

    expect(screen.getByText("Fast peer fix")).toBeInTheDocument();
    expect(
      screen.getByText("Searching other instances… 1/2"),
    ).toBeInTheDocument();

    await act(async () => {
      publishProgress?.({
        results: [fast],
        completedPeerCount: 2,
        totalPeerCount: 2,
        complete: true,
      });
      resolveSearch?.({ results: [fast] });
      await Promise.resolve();
    });

    expect(
      screen.queryByText(/Searching other instances/),
    ).not.toBeInTheDocument();
    expect(screen.getByText("1 result")).toBeInTheDocument();
  });

  it("prioritizes exact PRs and describes numeric substring matches", async () => {
    const exact = localThread({
      id: "exact",
      title: "Stacked PRs",
      prs: [pr(44, "PwrGit"), pr(49, "PwrGit")],
    });
    const substring = localThread({
      id: "substring",
      title: "Newer substring",
      prs: [pr(349)],
    });

    render(
      <SidebarSearchPopup
        threads={[substring, exact]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "49" },
    });

    const rows = screen.getAllByRole("row");
    expect(rows[0]).toHaveTextContent("Stacked PRs");
    expect(rows[0]).toHaveTextContent("#49");
    expect(rows[1]).toHaveTextContent("Newer substring");
    expect(rows[1]).toHaveTextContent("#349");
    await settleRemoteSearch();
  });

  it("renders every PR and moves an exact match into the visible pair", async () => {
    render(
      <SidebarSearchPopup
        threads={[
          localThread({
            id: "stacked",
            title: "Stacked pull requests",
            prs: [
              pr(16, "PwrSuiteLab"),
              pr(18, "PwrSuiteLab"),
              pr(21, "PwrSuiteLab"),
            ],
          }),
        ]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "18" },
    });

    const chips = Array.from(document.querySelectorAll("[data-pr-chip]"));
    expect(chips).toHaveLength(3);
    expect(chips.map((chip) => chip.textContent)).toEqual(["#18", "#16", "#21"]);
    expect(document.querySelector(".jump-palette__row-prs")).toHaveAttribute(
      "data-overflow",
      "true",
    );

    const strip = screen.getByLabelText("Pull requests");
    Object.defineProperties(strip, {
      clientWidth: { configurable: true, value: 126 },
      scrollWidth: { configurable: true, value: 260 },
      scrollLeft: { configurable: true, value: 0, writable: true },
    });
    fireEvent.wheel(strip, { cancelable: true, deltaY: 40 });
    expect(strip.scrollLeft).toBe(40);
    await settleRemoteSearch();
  });

  it("resets a retained PR strip when the query moves an exact match first", async () => {
    render(
      <SidebarSearchPopup
        threads={[
          localThread({
            id: "stacked",
            title: "Stacked pull requests",
            prs: [pr(16), pr(18), pr(21)],
          }),
        ]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "Stacked" } });
    const strip = screen.getByLabelText("Pull requests");
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      value: 40,
      writable: true,
    });

    fireEvent.change(input, { target: { value: "18" } });

    const chips = Array.from(document.querySelectorAll("[data-pr-chip]"));
    expect(chips.map((chip) => chip.textContent)).toEqual(["#18", "#16", "#21"]);
    expect(strip.scrollLeft).toBe(0);
    await settleRemoteSearch();
  });

  it("tabs through the active row PR chips and activates one without jumping", async () => {
    const onJumpToThread = vi.fn();
    const onClose = vi.fn();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(
      <SidebarSearchPopup
        threads={[
          localThread({
            id: "stacked",
            title: "Stacked pull requests",
            prs: [pr(16), pr(18)],
          }),
        ]}
        onJumpToThread={onJumpToThread}
        onClose={onClose}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "Stacked" } });
    const chips = screen.getAllByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#/,
    });
    const firstChip = chips[0]!;
    const secondChip = chips[1]!;

    fireEvent.keyDown(input, { key: "Tab" });
    expect(firstChip).toHaveFocus();
    fireEvent.keyDown(firstChip, { key: "Tab" });
    expect(secondChip).toHaveFocus();
    fireEvent.keyDown(secondChip, { key: "Tab" });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(secondChip).toHaveFocus();

    fireEvent.keyDown(secondChip, { key: "Enter" });
    expect(open).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/pull/18",
      "_blank",
      "noopener,noreferrer",
    );
    expect(onJumpToThread).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    await settleRemoteSearch();
  });

  it("arrows from local into remote rows and Enter selects the remote thread", async () => {
    const onJumpToThread = vi.fn();
    const onJumpToRemoteThread = vi.fn();
    jumpSearchRemoteThreads.mockResolvedValue({
      results: [remoteThread({ threadId: "r1", title: "Remote fix" })],
    });

    render(
      <SidebarSearchPopup
        threads={[localThread({ title: "Local fix" })]}
        onJumpToThread={onJumpToThread}
        onJumpToRemoteThread={onJumpToRemoteThread}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "fix" } });
    await settleRemoteSearch();

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onJumpToThread).not.toHaveBeenCalled();
    expect(onJumpToRemoteThread).toHaveBeenCalledTimes(1);
    expect(onJumpToRemoteThread.mock.calls[0][0].id).toBe("r1");
  });

  it("wraps the arrow keys from the first row to the last and back", async () => {
    const onJumpToThread = vi.fn();
    render(
      <SidebarSearchPopup
        threads={[
          localThread({ id: "a", title: "Fix alpha" }),
          localThread({ id: "b", title: "Fix bravo" }),
          localThread({ id: "c", title: "Fix charlie" }),
        ]}
        onJumpToThread={onJumpToThread}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "fix" } });
    await settleRemoteSearch();

    const selectedIndex = () =>
      screen
        .getAllByRole("row")
        .findIndex((row) => row.getAttribute("aria-selected") === "true");
    const rowCount = screen.getAllByRole("row").length;
    expect(rowCount).toBe(3);
    expect(selectedIndex()).toBe(0);

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(selectedIndex()).toBe(rowCount - 1);

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selectedIndex()).toBe(0);

    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToThread.mock.calls[0][0].id).toBe("c");
  });

  it("keeps a remote result when its backend and id collide locally", async () => {
    jumpSearchRemoteThreads.mockResolvedValue({
      results: [remoteThread({ threadId: "shared", title: "Remote fix" })],
    });

    render(
      <SidebarSearchPopup
        threads={[localThread({ id: "shared", title: "Local fix" })]}
        onJumpToThread={vi.fn()}
        onJumpToRemoteThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "fix" },
    });
    await settleRemoteSearch();

    expect(screen.getByText("Local fix")).toBeInTheDocument();
    expect(screen.getByText("Remote fix")).toBeInTheDocument();
    expect(screen.getByText("Other instances")).toBeInTheDocument();
  });

  it("hides remote hits that are already pinned into the local list", async () => {
    const pinnedLocally = remoteThread({ threadId: "r1", title: "Remote fix" });
    jumpSearchRemoteThreads.mockResolvedValue({ results: [pinnedLocally] });

    render(
      <SidebarSearchPopup
        threads={[pinnedLocally]}
        onJumpToThread={vi.fn()}
        onJumpToRemoteThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "fix" },
    });
    await settleRemoteSearch();

    // One row total: the local (pinned) one. No duplicate remote section row.
    expect(screen.getAllByText("Remote fix")).toHaveLength(1);
    expect(screen.queryByText("Other instances")).not.toBeInTheDocument();
  });

  it("drops stale remote responses from an earlier query", async () => {
    let resolveFirst:
      | ((value: { results: NavigationThreadSummary[] }) => void)
      | undefined;
    let publishFirst:
      | ((progress: FederationJumpSearchProgress) => void)
      | undefined;
    jumpSearchRemoteThreads
      .mockImplementationOnce(
        (_request, onProgress) => {
          publishFirst = onProgress;
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        },
      )
      .mockResolvedValueOnce({
        results: [remoteThread({ threadId: "r2", title: "Second query hit" })],
      });

    render(
      <SidebarSearchPopup
        threads={[]}
        onJumpToThread={vi.fn()}
        onJumpToRemoteThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "first" } });
    await settleRemoteSearch();
    fireEvent.change(input, { target: { value: "second" } });
    await settleRemoteSearch();

    await act(async () => {
      publishFirst?.({
        results: [remoteThread({ threadId: "r1", title: "Stale progress" })],
        completedPeerCount: 1,
        totalPeerCount: 2,
        complete: false,
      });
      resolveFirst?.({
        results: [remoteThread({ threadId: "r1", title: "Stale hit" })],
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("Stale progress")).not.toBeInTheDocument();
    expect(screen.queryByText("Stale hit")).not.toBeInTheDocument();
    expect(screen.getByText("Second query hit")).toBeInTheDocument();
  });

  it("does not query peers from a federation window", async () => {
    readRendererFederationTarget.mockReturnValue({
      scope: "remote",
      instanceId: "peer-laptop",
    });

    render(
      <SidebarSearchPopup
        threads={[localThread({ title: "Local fix" })]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "fix" },
    });
    await settleRemoteSearch();

    expect(jumpSearchRemoteThreads).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Searching other instances…"),
    ).not.toBeInTheDocument();
  });

  it("portals a modal dialog out of whatever mounted it", async () => {
    // The sidebar is a container-query element — a containing block for fixed
    // descendants — and ⌘B hides it with `display: none`. A palette left
    // inside it would center on the rail and vanish with it.
    render(
      <aside className="sidebar">
        <SidebarSearchPopup
          threads={[localThread({})]}
          onJumpToThread={vi.fn()}
          onClose={vi.fn()}
        />
      </aside>,
    );

    const dialog = screen.getByRole("dialog", { name: "Jump to thread" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.closest(".sidebar")).toBeNull();
    await settleRemoteSearch();
  });

  it("closes on a scrim press but not on a press inside the panel", async () => {
    const onClose = vi.fn();
    render(
      <SidebarSearchPopup
        threads={[localThread({})]}
        onJumpToThread={vi.fn()}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Jump to thread" });
    fireEvent.pointerDown(dialog);
    expect(onClose).not.toHaveBeenCalled();

    const scrim = dialog.parentElement;
    expect(scrim).not.toBeNull();
    fireEvent.pointerDown(scrim as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
    await settleRemoteSearch();
  });

  it("publishes the arrowed-to row's title cell through aria-activedescendant", async () => {
    render(
      <SidebarSearchPopup
        threads={[
          localThread({ id: "one", title: "First fix" }),
          localThread({ id: "two", title: "Second fix" }),
        ]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "fix" } });

    const titleCells = screen.getAllByRole("row")
      .map((row) => within(row).getAllByRole("gridcell")[0]!);
    expect(titleCells[0]).toHaveTextContent("First fix");
    expect(input).toHaveAttribute("aria-activedescendant", titleCells[0]?.id);
    // The active descendant is the title cell alone, so the rest of its row is its description.
    for (const cell of titleCells) {
      const [, meta] = within(cell.closest<HTMLElement>('[role="row"]')!).getAllByRole("gridcell");
      expect(cell).toHaveAttribute("aria-describedby", meta!.id);
    }

    fireEvent.keyDown(input, { key: "ArrowDown" });

    expect(input).toHaveAttribute("aria-activedescendant", titleCells[1]?.id);
    expect(screen.getByRole("row", { selected: true })).toHaveTextContent("Second fix");
    await settleRemoteSearch();
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    render(
      <SidebarSearchPopup
        threads={[localThread({})]}
        onJumpToThread={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Jump to thread" }), {
      key: "Escape",
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    await settleRemoteSearch();
  });

  it("still steers from the keyboard after a press on the panel's chrome", async () => {
    // Pressing non-focusable chrome (the footer legend, the padding around the
    // field) moves focus to <body> in Chromium. A handler bound to the input
    // alone would leave Escape, ↑↓, and typing all dead from here.
    const onJumpToThread = vi.fn();
    render(
      <SidebarSearchPopup
        threads={[
          localThread({ id: "one", title: "First fix" }),
          localThread({ id: "two", title: "Second fix" }),
        ]}
        onJumpToThread={onJumpToThread}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "fix" } });

    const dialog = screen.getByRole("dialog", { name: "Jump to thread" });
    // jsdom doesn't implement the focus-move-on-mousedown default, so assert
    // the suppression itself rather than an activeElement it hands us free.
    // fireEvent returns false once a handler called preventDefault.
    expect(fireEvent.mouseDown(screen.getByText("↑↓ navigate"))).toBe(false);

    // Dispatched on the dialog, not the field: a handler bound to the input
    // would never see these.
    fireEvent.keyDown(dialog, { key: "ArrowDown" });
    fireEvent.keyDown(dialog, { key: "Enter" });

    expect(onJumpToThread).toHaveBeenCalledTimes(1);
    expect(onJumpToThread.mock.calls[0][0].id).toBe("two");
    await settleRemoteSearch();
  });

  it("moves one row per arrow press, not two", async () => {
    // The handler moved from the field to the panel; leaving a copy on both
    // would double-count every keystroke as it bubbled.
    const onJumpToThread = vi.fn();
    render(
      <SidebarSearchPopup
        threads={[
          localThread({ id: "one", title: "First fix", updatedAt: 3_000 }),
          localThread({ id: "two", title: "Second fix", updatedAt: 2_000 }),
          localThread({ id: "three", title: "Third fix", updatedAt: 1_000 }),
        ]}
        onJumpToThread={onJumpToThread}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "fix" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onJumpToThread.mock.calls[0][0].id).toBe("two");
    await settleRemoteSearch();
  });

  it("keeps Tab inside the modal instead of walking into the dimmed app", async () => {
    render(
      <SidebarSearchPopup
        threads={[localThread({})]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    const tab = fireEvent.keyDown(input, { key: "Tab" });

    // fireEvent returns false once a handler called preventDefault.
    expect(tab).toBe(false);
    await settleRemoteSearch();
  });

  it("counts local and remote hits together in the footer", async () => {
    jumpSearchRemoteThreads.mockResolvedValue({
      results: [remoteThread({ threadId: "r1", title: "Remote fix" })],
    });

    render(
      <SidebarSearchPopup
        threads={[localThread({ title: "Local fix" })]}
        onJumpToThread={vi.fn()}
        onJumpToRemoteThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "fix" },
    });
    await settleRemoteSearch();

    expect(screen.getByText("2 results")).toBeInTheDocument();
  });

  it("counts a lone hit in the singular", async () => {
    render(
      <SidebarSearchPopup
        threads={[localThread({ title: "Local fix" })]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "fix" },
    });

    expect(screen.getByText("1 result")).toBeInTheDocument();
    await settleRemoteSearch();
  });
});

/** The sidebar's ⌘K, or the Star Map's Fly to thread button. */
function Opener(props: {
  onLayerKeyDown?: (key: string) => void;
  threads?: NavigationThreadSummary[];
}) {
  const [open, setOpen] = useState(false);
  return (
    // The Star Map hosts the palette, and its layer reads keys through the
    // React tree the palette portals out of.
    <div onKeyDown={(event) => props.onLayerKeyDown?.(event.key)}>
      <button type="button" onClick={() => setOpen(true)}>
        Jump
      </button>
      {open ? (
        <SidebarSearchPopup
          threads={props.threads ?? [localThread({})]}
          onJumpToThread={vi.fn()}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

function openFromButton(props: Parameters<typeof Opener>[0] = {}): HTMLElement {
  render(<Opener {...props} />);
  const button = screen.getByRole("button", { name: "Jump" });
  button.focus();
  act(() => button.click());
  return button;
}

/** A dialog already open when ⌘K opens the palette over it. */
function DialogBeneath(props: { onFocusIn: () => void }) {
  const ref = useModalDialog({ onClose: () => undefined });
  return (
    <div ref={ref} role="dialog" aria-label="Dialog beneath" onFocus={props.onFocusIn}>
      <button type="button">Beneath first</button>
      <button type="button">Beneath last</button>
    </div>
  );
}

describe("SidebarSearchPopup, focus", () => {
  it("returns focus to what opened it when Escape closes it", async () => {
    const button = openFromButton();
    expect(screen.getByRole("combobox", { name: "Jump to thread" })).toHaveFocus();
    pressEscape();
    expect(screen.queryByRole("dialog", { name: "Jump to thread" })).toBeNull();
    expect(button).toHaveFocus();
    await settleRemoteSearch();
  });

  it("keeps its Escape from the tree it portals out of", async () => {
    const onLayerKeyDown = vi.fn();
    openFromButton({ onLayerKeyDown });
    pressEscape();
    expect(screen.queryByRole("dialog", { name: "Jump to thread" })).toBeNull();
    expect(onLayerKeyDown).not.toHaveBeenCalledWith("Escape");
    await settleRemoteSearch();
  });

  it("keeps a 60-Tab walk inside, through the active row's PR chips", async () => {
    openFromButton({
      threads: [localThread({ id: "stacked", title: "Stacked", prs: [pr(16), pr(18)] })],
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Jump to thread" }), {
      target: { value: "Stacked" },
    });
    const dialog = screen.getByRole("dialog", { name: "Jump to thread" });
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
    await settleRemoteSearch();
  });

  it("answers Tab alone when it opens over a dialog", async () => {
    // Both would otherwise act on one keypress: the dialog beneath pulled
    // focus to its own first control, and the palette pulled it back.
    const onFocusIn = vi.fn();
    render(<DialogBeneath onFocusIn={onFocusIn} />);
    openFromButton({
      threads: [localThread({ id: "stacked", title: "Stacked", prs: [pr(16)] })],
    });
    const input = screen.getByRole("combobox", { name: "Jump to thread" });
    fireEvent.change(input, { target: { value: "Stacked" } });
    onFocusIn.mockClear();
    pressTab();
    expect(screen.getByRole("button", { name: /Open pwrdrvr\/PwrAgent#16/ })).toHaveFocus();
    pressTab();
    expect(input).toHaveFocus();
    expect(onFocusIn).not.toHaveBeenCalled();
    await settleRemoteSearch();
  });
});

describe("project destinations", () => {
  const project = { key: "directory:/repos/PwrAgnt", kind: "directory" as const, label: "PwrAgnt", path: "/repos/PwrAgnt" };

  it.each([
    ["darwin", "C:/PwrLab/repos/PwrAgent", "/Users/example/repos/PwrAgnt", "Windows"],
    ["linux", "\\\\workstation\\repos\\PwrAgent", "/home/example/repos/PwrAgnt", "Windows"],
    ["win32", "/Users/example/repos/PwrAgent", "C:/repos/PwrAgnt", "Unix"],
  ])("prefers local projects on %s and annotates foreign paths", async (platform, foreignPath, localPath, foreignPlatform) => {
    desktopApi.platform = platform;
    const foreign = { ...project, key: `directory:${foreignPath}`, label: "PwrAgent", path: foreignPath };
    const local = { ...project, key: `directory:${localPath}`, path: localPath };
    const select = vi.fn();
    render(<SidebarSearchPopup projects={[foreign, local]} threads={[]}
      onJumpToProject={select} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "pa" } });
    await settleRemoteSearch();
    const rows = screen.getAllByRole("row");
    expect(rows[0]).toHaveTextContent(localPath);
    expect(within(rows[1]).getByText(`Other machine · ${foreignPlatform}`)).toBeInTheDocument();
    expect(within(rows[0]).queryByText(/Other machine/)).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).toHaveBeenCalledWith(local);
  });

  it("keeps local projects ahead of exact foreign matches before applying the result limit", async () => {
    const foreign = Array.from({ length: 8 }, (_, index) => ({ ...project,
      key: `directory:C:/repos/${index}/PwrAgnt`, path: `C:/repos/${index}/PwrAgnt` }));
    const local = { ...project, key: "directory:/repos/PwrAgnt-tools", label: "PwrAgnt tools", path: "/repos/PwrAgnt-tools" };
    const empty = await getNavigationQueryPage();
    getNavigationQueryPage.mockResolvedValue({ ...empty, directories: foreign.map((directory) => ({ ...directory,
      counts: empty.counts, pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false })) });
    render(<SidebarSearchPopup projects={[local]} threads={[]}
      onJumpToProject={vi.fn()} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "PwrAgnt" } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row")).toHaveLength(8);
    expect(screen.getAllByRole("row")[0]).toHaveTextContent(local.path);
  });

  it("labels project destinations with their known owner in a federation viewer", async () => {
    readRendererFederationTarget.mockReturnValue({ scope: "remote", instanceId: "windows-peer" });
    const destination = { ...project, key: "directory:C:/repos/PwrAgent", path: "C:/repos/PwrAgent" };
    render(<SidebarSearchPopup projects={[destination]} threads={[]}
      onJumpToProject={vi.fn()} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "pa" } });
    await settleRemoteSearch();
    expect(screen.getByLabelText("Runs on Windows workstation")).toBeInTheDocument();
    expect(screen.queryByText(/Other machine/)).not.toBeInTheDocument();
  });

  it.each([
    ["PwrSuiteLab", "PWS"], ["PwrAgent", "pa"], ["PwrSnap", "Ps"], ["trading-system", "ts"],
  ])("opens the loaded project %s by initials %s", async (name, query) => {
    const destination = { ...project, label: name, path: `/repos/${name}` };
    const select = vi.fn();
    render(<SidebarSearchPopup projects={[destination]} threads={[]}
      onJumpToProject={select} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: query } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row")[0]).toHaveTextContent(name);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).toHaveBeenCalledWith(destination);
  });

  it("keeps an unloaded owner project when its initials match a mixed-case query", async () => {
    const destination = { ...project, label: "PwrSuiteLab", path: "/repos/PwrSuiteLab" };
    getNavigationQueryPage.mockResolvedValue({ protocol: 2, queryKey: "projects", generation: "generation", ownerEpoch: "owner",
      countsRevision: "counts", counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" },
      entries: [], directories: [{ ...destination, counts: { total: 0, active: 0, unread: 0, review: 0 },
        pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false }], complete: true });
    render(<SidebarSearchPopup projects={[]} threads={[]}
      onJumpToProject={vi.fn()} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "PwS" } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row")[0]).toHaveTextContent("PwrSuiteLab");
  });

  it("ranks a case-insensitive exact project before prefix projects and thread metadata, and Enter opens it", async () => {
    const onJumpToProject = vi.fn();
    const onJumpToThread = vi.fn();
    const onClose = vi.fn();
    render(<SidebarSearchPopup
      projects={[{ ...project, key: "other", label: "PwrAgnt tools", path: "/repos/tools" }, project]}
      threads={[localThread({ title: "PwrAgnt thread" })]}
      onJumpToProject={onJumpToProject} onJumpToThread={onJumpToThread} onClose={onClose}
    />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "  pwragnt  " } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row")[0]).toHaveTextContent("PwrAgnt/repos/PwrAgntProject");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToProject).toHaveBeenCalledWith(project);
    expect(onJumpToThread).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  // `pwr` is a prefix of every repository under ~/pwrdrvr. Leading with those
  // rows made Enter open a project launchpad, and switch the sidebar to
  // Directories, when the operator had typed part of a thread title.
  it("lists prefix and path project matches after the threads, so Enter opens the thread", async () => {
    const onJumpToProject = vi.fn();
    const onJumpToThread = vi.fn();
    const thread = localThread({ title: "PwrSuite release notes" });
    const pathOnly = { ...project, key: "docs", label: "docs", path: "/repos/pwrdrvr/docs" };
    render(<SidebarSearchPopup
      projects={[project, pathOnly]}
      threads={[thread]}
      onJumpToProject={onJumpToProject} onJumpToThread={onJumpToThread} onClose={vi.fn()}
    />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "pwr" } });
    await settleRemoteSearch();
    const rows = screen.getAllByRole("row");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("PwrSuite release notes"),
      expect.stringContaining("/repos/PwrAgnt"),
      expect.stringContaining("/repos/pwrdrvr/docs"),
    ]);
    // The divider is presentation, outside the rows, as "Other instances" is.
    expect(screen.getByText("Projects")).toHaveAttribute("role", "presentation");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToThread).toHaveBeenCalledWith(thread);
    expect(onJumpToProject).not.toHaveBeenCalled();

    // The trailing projects stay reachable from the keyboard.
    fireEvent.change(input, { target: { value: "pwr " } });
    await settleRemoteSearch();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToProject).toHaveBeenCalledWith(project);
  });

  // A thread the current lens does not hold is not in the loaded rows, so only
  // the debounced owner search finds it. Until that answers, the path-matching
  // projects would be the only rows, and an early Enter would open one.
  it("holds trailing projects until the owner search can offer a thread", async () => {
    const thread = localThread({ id: "off-lens", title: "PwrSuite release notes" });
    const row = { ...thread, ref: { backend: "codex" as const, threadId: thread.id }, rowRevision: "revision",
      ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" as const };
    const empty = await getNavigationQueryPage();
    getNavigationQueryPage.mockImplementation((async (request: { query: { kind: string } }) => request.query.kind === "search"
      ? { ...empty, entries: [{ row, orderKey: "one", placement: { kind: "root" } }] }
      : empty) as never);
    const onJumpToProject = vi.fn();
    const onJumpToThread = vi.fn();
    render(<SidebarSearchPopup projects={[project]} threads={[]}
      onJumpToProject={onJumpToProject} onJumpToThread={onJumpToThread} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "pwr" } });

    expect(screen.queryAllByRole("row")).toHaveLength(0);
    expect(screen.queryByText("No threads or projects match")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToProject).not.toHaveBeenCalled();

    await settleRemoteSearch();
    await settleRemoteSearch();
    expect(screen.getAllByRole("row").map((row) => row.textContent)).toEqual([
      expect.stringContaining("PwrSuite release notes"),
      expect.stringContaining("/repos/PwrAgnt"),
    ]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToThread).toHaveBeenCalledWith(expect.objectContaining({ id: thread.id }));
    expect(onJumpToProject).not.toHaveBeenCalled();
  });

  it("finds an owner project absent from loaded sidebar rows and keeps thread keyboard navigation", async () => {
    getNavigationQueryPage.mockResolvedValue({ protocol: 2, queryKey: "projects", generation: "generation", ownerEpoch: "owner",
      countsRevision: "counts", counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" },
      entries: [], directories: [{ ...project, counts: { total: 0, active: 0, unread: 0, review: 0 },
        pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false }], complete: true });
    const thread = localThread({ title: "PwrAgnt thread" });
    const onJumpToThread = vi.fn();
    render(<SidebarSearchPopup projects={[]} threads={[thread]}
      onJumpToProject={vi.fn()} onJumpToThread={onJumpToThread} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "PwrAgnt" } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row")[0]).toHaveTextContent("Project");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToThread).toHaveBeenCalledWith(thread);
  });
});

describe("project mentions", () => {
  const inProject = (id: string, title: string, label: string, updatedAt: number) => localThread({
    id, title, updatedAt, linkedDirectories: [{ id, kind: "local", label, path: `/repos/${label}` }],
  });

  it("scopes threads to an @project mention and offers no project rows", async () => {
    const busy = Array.from({ length: 10 }, (_, index) =>
      inProject(`busy-${index}`, `MCP gateway ${index}`, "media-services", 100 + index));
    const quiet = inProject("quiet", "MCP config", "pinecone-api", 1);
    const onJumpToThread = vi.fn();
    render(<SidebarSearchPopup
      projects={[{ key: "directory:/repos/pinecone-api", kind: "directory", label: "pinecone-api", path: "/repos/pinecone-api" }]}
      threads={[...busy, quiet]}
      onJumpToProject={vi.fn()} onJumpToThread={onJumpToThread} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@pinecone-api mcp" } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row")).toHaveLength(1);
    expect(screen.getByRole("row")).toHaveTextContent("MCP config");
    expect(getNavigationQueryPage).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ kind: "directory-index" }) }), expect.any(String));
    expect(getNavigationQueryPage).toHaveBeenCalledWith(expect.objectContaining({
      query: { kind: "search", text: "@pinecone-api mcp" } }), expect.any(String));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToThread).toHaveBeenCalledWith(quiet);
  });

  it("lists a project's threads once a bare in:@project mention is complete", async () => {
    render(<SidebarSearchPopup threads={[
      inProject("a", "Alpha", "pinecone-api", 2), inProject("b", "Beta", "media-services", 3),
    ]} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "in:@pine " } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row").map((row) => row.textContent)).toEqual([expect.stringContaining("Alpha")]);
  });

  const directories = [
    { key: "directory:/repos/pinecone-api", kind: "directory" as const, label: "pinecone-api", path: "/repos/pinecone-api" },
    { key: "directory:/repos/media-services", kind: "directory" as const, label: "media-services", path: "/repos/media-services" },
  ];

  it.each([["Enter"], ["Tab"]])("suggests projects for a partial mention and %s completes it", async (key) => {
    const onJumpToProject = vi.fn();
    render(<SidebarSearchPopup projects={directories}
      threads={[inProject("a", "MCP config", "pinecone-api", 2), inProject("b", "MCP gateway", "media-services", 3)]}
      onJumpToProject={onJumpToProject} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "mcp in:@pin" } });
    await settleRemoteSearch();
    expect(screen.getByRole("grid", { name: "Projects" })).toBeInTheDocument();
    expect(screen.getAllByRole("row").map((row) => row.textContent)).toEqual([expect.stringContaining("pinecone-api")]);
    expect(screen.getByText("↵ narrow to project")).toBeInTheDocument();
    fireEvent.keyDown(input, { key });
    expect(input.value).toBe("mcp in:@pinecone-api ");
    expect(input.selectionStart).toBe(input.value.length);
    expect(onJumpToProject).not.toHaveBeenCalled();
    await settleRemoteSearch();
    expect(screen.getAllByRole("row").map((row) => row.textContent)).toEqual([expect.stringContaining("MCP config")]);
  });

  it("lists every project for a bare @ and says when none match", async () => {
    render(<SidebarSearchPopup projects={directories} threads={[]} onJumpToThread={vi.fn()} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });
    await settleRemoteSearch();
    expect(screen.getAllByRole("row")).toHaveLength(2);
    fireEvent.change(input, { target: { value: "@zzz" } });
    await settleRemoteSearch();
    expect(screen.getByText("No matching projects")).toBeInTheDocument();
  });
});

// Model: what Enter does. A row to open → plain ↵ opens it. No row → plain ↵
// hands the query to the search screen. ⌘↵ / Ctrl+↵ hands it over either way.
// A surface without a search screen (the Star Map) offers none of it.
describe("SidebarSearchPopup search all", () => {
  const threads = [localThread({ id: "deploy", title: "Deploy the docs site" })];

  function open(onSearchAllThreads?: (query: string) => void) {
    const onJumpToThread = vi.fn();
    const onClose = vi.fn();
    render(
      <SidebarSearchPopup
        threads={threads}
        onJumpToThread={onJumpToThread}
        onSearchAllThreads={onSearchAllThreads}
        onClose={onClose}
      />,
    );
    return { input: screen.getByRole("combobox", { name: "Jump to thread" }), onJumpToThread, onClose };
  }

  it("hands an unmatched query to the search screen on Enter and says so", async () => {
    const searchAll = vi.fn();
    const { input, onJumpToThread, onClose } = open(searchAll);
    fireEvent.change(input, { target: { value: "  4c1e9ab " } });
    await settleRemoteSearch();
    expect(screen.getByText("No threads match")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Search message content for “4c1e9ab”" }))
      .toBeInTheDocument();
    // The footer's ↵ entry names what ↵ does now.
    expect(screen.getByRole("button", { name: "↵ search all" })).toBeInTheDocument();
    expect(screen.queryByText("↵ open")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(searchAll).toHaveBeenCalledExactlyOnceWith("4c1e9ab");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onJumpToThread).not.toHaveBeenCalled();
  });

  it("waits on Enter while the quick search may still add a row", async () => {
    const answer = Promise.withResolvers<NavigationQueryPage>();
    const empty = await getNavigationQueryPage();
    getNavigationQueryPage.mockReturnValue(answer.promise);
    const searchAll = vi.fn();
    const { input } = open(searchAll);
    fireEvent.change(input, { target: { value: "off page" } });
    await settleRemoteSearch();
    // Still searching: ↵ keeps its meaning, and the chord is the way across.
    expect(screen.getByText("↵ open")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "⌘↵ search all" })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(searchAll).not.toHaveBeenCalled();

    await act(async () => answer.resolve(empty));
    expect(screen.getByRole("button", { name: "↵ search all" })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(searchAll).toHaveBeenCalledExactlyOnceWith("off page");
  });

  it("names the key on the field for assistive tech", async () => {
    const { input } = open(vi.fn());
    expect(input).not.toHaveAttribute("aria-keyshortcuts");
    fireEvent.change(input, { target: { value: "deploy" } });
    await settleRemoteSearch();
    expect(input).toHaveAccessibleDescription("⌘↵ search all");
    expect(input).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
    fireEvent.change(input, { target: { value: "4c1e9ab" } });
    await settleRemoteSearch();
    expect(input).toHaveAccessibleDescription("↵ search all");
    expect(input).toHaveAttribute("aria-keyshortcuts", "Enter");
    expect(screen.getByRole("status")).toHaveTextContent("No threads match");
  });

  it("runs from the empty state's button", async () => {
    const searchAll = vi.fn();
    const { input } = open(searchAll);
    fireEvent.change(input, { target: { value: "4c1e9ab" } });
    await settleRemoteSearch();
    fireEvent.click(screen.getByRole("button", { name: /Search message content/ }));
    expect(searchAll).toHaveBeenCalledExactlyOnceWith("4c1e9ab");
  });

  it("opens the row on Enter and searches everything on the chord or the footer button", async () => {
    const searchAll = vi.fn();
    const { input, onJumpToThread } = open(searchAll);
    fireEvent.change(input, { target: { value: "deploy" } });
    await settleRemoteSearch();
    expect(resultTitles()).toEqual(["Deploy the docs site"]);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpToThread).toHaveBeenCalledWith(expect.objectContaining({ id: "deploy" }));
    expect(searchAll).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "⌘↵ search all" }));
    expect(searchAll.mock.calls).toEqual([["deploy"], ["deploy"], ["deploy"]]);
    expect(onJumpToThread).toHaveBeenCalledTimes(1);
  });

  it("names the chord for the platform", async () => {
    desktopApi.platform = "win32";
    const { input } = open(vi.fn());
    fireEvent.change(input, { target: { value: "deploy" } });
    await settleRemoteSearch();
    expect(screen.getByRole("button", { name: "Ctrl+↵ search all" })).toBeInTheDocument();
  });

  it("offers nothing before a query, while a project mention completes, or without a search screen", async () => {
    const searchAll = vi.fn();
    const { input } = open(searchAll);
    expect(screen.queryByRole("button", { name: /search all/ })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    fireEvent.change(input, { target: { value: "@zzz" } });
    await settleRemoteSearch();
    expect(screen.getByText("No matching projects")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /search/i })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(searchAll).not.toHaveBeenCalled();
  });

  it("keeps the Star Map's palette as it was", async () => {
    const { input, onClose } = open();
    fireEvent.change(input, { target: { value: "4c1e9ab" } });
    await settleRemoteSearch();
    expect(screen.getByText("No threads match")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /search/i })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("drops non-matching remote rows from an earlier query before Enter can open them", async () => {
    const remote123 = { ...remoteThread({ threadId: "r-123", title: "Remote PR 123" }), prs: [pr(123)] };
    jumpSearchRemoteThreads
      .mockResolvedValueOnce({ results: [remote123] })
      .mockImplementationOnce(() => new Promise(() => {}));
    const onJumpRemote = vi.fn();
    render(
      <SidebarSearchPopup
        threads={[]}
        onJumpToThread={vi.fn()}
        onJumpToRemoteThread={onJumpRemote}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#123" } });
    await settleRemoteSearch();
    expect(screen.getByText("Remote PR 123")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "#99999" } });
    expect(screen.queryByText("Remote PR 123")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpRemote).not.toHaveBeenCalled();
  });

  it("excludes archived and subagent rows in immediate filtering and matches owner recency/exact-PR ranking", async () => {
    const archived = localThread({ id: "arch", title: "Archived #12345", archivedAt: 1_000, prs: [pr(12345)] });
    const subagent = localThread({
      id: "sub",
      title: "Subagent #12345",
      codexNativeSubAgent: { parentThreadId: "p1", role: "worker" } as NavigationThreadSummary["codexNativeSubAgent"],
      prs: [pr(12345)],
    });
    const olderExact = localThread({ id: "old", title: "Older exact", updatedAt: 100, prs: [pr(12345)] });
    const newerExact = localThread({ id: "new", title: "Newer exact", updatedAt: 500, prs: [pr(12345)] });
    const staleOwnerSub = localThread({ id: "owner-sub", title: "Mentions 123450", updatedAt: 900, prs: [pr(123450)] });
    getNavigationQueryPage.mockResolvedValue(recentPage([staleOwnerSub]));

    render(
      <SidebarSearchPopup
        threads={[archived, subagent, olderExact, newerExact]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#12345" } });
    expect(resultTitles()).toEqual(["Newer exact", "Older exact"]);

    await settleRemoteSearch();
    expect(resultTitles()).toEqual(["Newer exact", "Older exact", "Mentions 123450"]);
  });

  it("forgets a disappeared picked row so a later reappearance does not teleport highlight", async () => {
    const a = localThread({ id: "a", title: "Match A", updatedAt: 300, prs: [pr(123)] });
    const b = localThread({ id: "b", title: "Match B", updatedAt: 200, prs: [pr(123)] });
    const c = localThread({ id: "c", title: "Match C", updatedAt: 100, prs: [pr(123)] });
    let resolveOwner!: (page: NavigationQueryPage) => void;
    getNavigationQueryPage.mockImplementation(() => new Promise((resolve) => { resolveOwner = resolve; }));

    const { rerender } = render(
      <SidebarSearchPopup
        threads={[a, b]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#123" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("row", { selected: true })).toHaveTextContent("Match B");

    rerender(
      <SidebarSearchPopup
        threads={[a, c]}
        onJumpToThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("row", { selected: true })).toHaveTextContent("Match C");

    await settleRemoteSearch();
    await act(async () => {
      resolveOwner(recentPage([a, c, b]));
      await Promise.resolve();
    });
    expect(screen.getByRole("row", { selected: true })).toHaveTextContent("Match C");
  });
});
