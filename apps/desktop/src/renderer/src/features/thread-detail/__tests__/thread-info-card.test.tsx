import "@testing-library/jest-dom/vitest";
import type {
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationRow,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  ReadThreadFamilyPricingRequest,
  ReadThreadFamilyPricingResponse,
  ThreadFamilyPricingMember,
} from "@pwragent/shared/thread-family-pricing";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ThreadLinkProvider } from "../../../lib/thread-links";
import { ThreadChip } from "../ThreadChip";
import { ThreadInfoCard } from "../ThreadInfoCard";
import { checkLabelContentNameMatch } from "../../../test/ui-interaction-invariants";
import {
  clearThreadInfoCostCache,
  readThreadInfoCost,
  threadInfoCost,
  threadInfoFacts,
  threadInfoOwner,
  threadInfoRowFacts,
} from "../thread-info";

const THREAD_ID = "7f3c91d2-4b8e-7a10-9c5d-2e6f0a1b3c48";
const HOUR = 60 * 60 * 1000;

function summary(overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id: THREAD_ID,
    title: "Archived worktree cleanup flake",
    titleSource: "generated",
    source: "codex",
    linkedDirectories: [],
    inbox: { unread: false },
    createdAt: Date.now() - 11 * HOUR,
    updatedAt: Date.now() - 18 * 60 * 1000,
    gitBranch: "fix/archived-worktree-reaudit",
    model: "gpt-6.1-sol",
    reasoningEffort: "xhigh",
    executionMode: "full-access",
    threadStatus: "idle",
    ...overrides,
  } as NavigationThreadSummary;
}

function member(overrides: Partial<ThreadFamilyPricingMember>): ThreadFamilyPricingMember {
  return {
    backend: "codex", threadId: THREAD_ID, title: "Member", self: false, active: false,
    totalCostMicros: 0, usageLineCount: 1, unpricedUsageLineCount: 0,
    ...overrides,
  };
}

function family(members: ThreadFamilyPricingMember[]): ReadThreadFamilyPricingResponse {
  return { members, readAt: 0 } as ReadThreadFamilyPricingResponse;
}

type ReadFamily = NonNullable<DesktopApi["readThreadFamilyPricing"]>;
type QueryPage = NonNullable<DesktopApi["getNavigationQueryPage"]>;
type SelectedDetail = NonNullable<DesktopApi["getNavigationSelectedDetail"]>;
let api: {
  readThreadFamilyPricing: ReturnType<typeof vi.fn<ReadFamily>>;
  getNavigationQueryPage: ReturnType<typeof vi.fn<QueryPage>>;
  getNavigationSelectedDetail: ReturnType<typeof vi.fn<SelectedDetail>>;
};

beforeEach(() => {
  clearThreadInfoCostCache();
  api = {
    readThreadFamilyPricing: vi.fn<ReadFamily>(async (_request: ReadThreadFamilyPricingRequest) => family([
      member({ self: true, totalCostMicros: 3_160_000 }),
      member({ threadId: "child-1", totalCostMicros: 4_000_000 }),
      member({ threadId: "child-2", totalCostMicros: 1_870_000 }),
    ])),
    getNavigationQueryPage: vi.fn<QueryPage>(async (_request: NavigationQueryRequest): Promise<NavigationQueryPage> => ({
      entries: [], complete: true, coverage: { state: "complete" },
    }) as unknown as NavigationQueryPage),
    getNavigationSelectedDetail: vi.fn<SelectedDetail>(async ({ ref, lookup }) => ({
      protocol: 2, ref, lookup, revision: "missing", readiness: "ready", identity: "unresolved",
    })),
  };
  (window as Window & { pwragent?: unknown }).pwragent = api;
});

afterEach(() => {
  delete (window as Window & { pwragent?: unknown }).pwragent;
});

function renderChip(link: { instanceId?: string; instanceLabel?: string }, threads: NavigationThreadSummary[]) {
  return render(
    <ThreadLinkProvider onShowThread={vi.fn()} threads={threads}>
      <ThreadChip
        fallbackLabel="Archived worktree cleanup flake"
        link={{ backend: "codex", threadId: THREAD_ID, title: "", ...link }}
        onOpen={vi.fn()}
      />
    </ThreadLinkProvider>,
  );
}

async function openCard() {
  await act(async () => {
    fireEvent.focus(screen.getByRole("button", { name: /^Open thread/ }));
    await Promise.resolve();
    await Promise.resolve();
  });
  return screen.getByRole("tooltip");
}

describe("thread info helpers", () => {
  it("reads running, offline and settings from a row", () => {
    expect(threadInfoFacts(summary({ threadStatus: "active" }))).toMatchObject({
      running: true, subAgentWorking: false, model: "gpt-6.1-sol", reasoningEffort: "xhigh",
      executionMode: "full-access", ownerOffline: false,
    });
    expect(threadInfoFacts(summary({ hasActiveSubAgent: true })).subAgentWorking).toBe(true);
    expect(threadInfoFacts(summary({ hasBackgroundTasks: true })).running).toBe(true);
    expect(threadInfoFacts(summary({ federation: {
      ref: { backend: "codex", threadId: THREAD_ID, target: { scope: "remote", instanceId: "lab" } },
      instanceLabel: "lab-mini / default", peerStatus: "disconnected",
    } })).ownerOffline).toBe(true);
  });

  it("totals a family and marks a floor", () => {
    expect(threadInfoCost(family([
      member({ self: true, totalCostMicros: 1_000_000 }),
      member({ threadId: "c", totalCostMicros: 2_000_000, unpricedUsageLineCount: 1 }),
    ]))).toEqual({ state: "ready", ownMicros: 1_000_000, totalMicros: 3_000_000, subThreadCount: 1, partial: true });
    expect(threadInfoCost(family([
      member({ backend: "acp:antigravity", self: true, totalCostMicros: 1_367_000, omittedSubAgentCount: 1 }),
    ]))).toEqual({ state: "ready", ownMicros: 1_367_000, totalMicros: 1_367_000, subThreadCount: 0, partial: true });
    expect(threadInfoCost(family([member({ self: true, unavailable: true })]))).toEqual({ state: "unavailable" });
  });

  it("asks the link's owner, else the window's", () => {
    const window = { scope: "remote" as const, instanceId: "peer" };
    expect(threadInfoOwner({ backend: "codex", threadId: "t", instanceId: "lab" }, window))
      .toEqual({ scope: "remote", instanceId: "lab" });
    expect(threadInfoOwner({ backend: "codex", threadId: "t" }, window)).toBe(window);
    expect(threadInfoOwner({ backend: "codex", threadId: "t" }, undefined)).toBeUndefined();
  });

  it("reads cost once per thread within 30 seconds", async () => {
    const target = { backend: "codex" as const, threadId: THREAD_ID };
    await readThreadInfoCost(api, target, undefined, 1_000);
    await readThreadInfoCost(api, target, undefined, 20_000);
    expect(api.readThreadFamilyPricing).toHaveBeenCalledTimes(1);
    await readThreadInfoCost(api, target, undefined, 40_000);
    expect(api.readThreadFamilyPricing).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer cost read when an older one fails", async () => {
    const target = { backend: "codex" as const, threadId: THREAD_ID };
    let fail: (error: Error) => void = () => {};
    api.readThreadFamilyPricing.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const older = readThreadInfoCost(api, target, undefined, 1_000);
    const newer = readThreadInfoCost(api, target, undefined, 40_000);
    fail(new Error("offline"));
    expect(await older).toEqual({ state: "unavailable" });
    expect(await readThreadInfoCost(api, target, undefined, 41_000)).toBe(await newer);
    expect(api.readThreadFamilyPricing).toHaveBeenCalledTimes(2);
  });
});

describe("thread chip hover card", () => {
  it("resolves and caches an unmounted transcript link before hover or click", async () => {
    const ownerRow = { ...summary({ title: "Owner's actual title" }),
      ref: { backend: "codex", threadId: THREAD_ID } } as NavigationRow;
    api.getNavigationQueryPage.mockResolvedValue({ entries: [{ row: ownerRow }] } as unknown as NavigationQueryPage);
    const show = vi.fn();
    const chip = (messageId?: string) => <ThreadChip fallbackLabel="Old transcript label" onOpen={show}
      link={{ backend: "codex", threadId: THREAD_ID, title: "", instanceId: "lab", messageId }} />;
    const view = render(<ThreadLinkProvider onShowThread={show} threads={[]}>{chip("message-1")}{chip()}</ThreadLinkProvider>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Open thread Owner's actual title" })).toHaveLength(2));
    expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(1);
    expect(api.readThreadFamilyPricing).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Open thread Owner's actual title" })[1]!);
    expect(show.mock.lastCall?.[0].messageId).toBeUndefined();
    view.rerender(<ThreadLinkProvider onShowThread={show} threads={[]}><span>Another transcript</span></ThreadLinkProvider>);
    view.rerender(<ThreadLinkProvider onShowThread={show} threads={[]}>{chip()}</ThreadLinkProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: "Open thread Owner's actual title" })).toBeInTheDocument());
    const card = await openCard();
    expect(card).toHaveTextContent("gpt-6.1-sol");
    expect(card).not.toHaveTextContent("not found");
    expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(1);
  });

  it("keeps a loaded navigation title when an older encounter read settles later", async () => {
    let finish!: (page: NavigationQueryPage) => void;
    api.getNavigationQueryPage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const chip = <ThreadChip link={{ backend: "codex", threadId: THREAD_ID, title: "" }} onOpen={vi.fn()} />;
    const view = render(<ThreadLinkProvider onShowThread={vi.fn()} threads={[]}>{chip}</ThreadLinkProvider>);
    view.rerender(<ThreadLinkProvider onShowThread={vi.fn()} threads={[summary({ title: "New navigation title" })]}>
      {chip}
    </ThreadLinkProvider>);
    await act(async () => finish({ entries: [{ row: {
      ...summary({ title: "Old encounter title" }), ref: { backend: "codex", threadId: THREAD_ID },
    } }] } as NavigationQueryPage));
    expect(screen.getByRole("button", { name: "Open thread New navigation title" })).toBeInTheDocument();
    expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("retains newer navigation facts after paging out (encounter pending=%s)", async (pending) => {
    const oldRow = { ...summary({ title: "Old encounter title", threadStatus: "active" }),
      ref: { backend: "codex", threadId: THREAD_ID } } as NavigationRow;
    let finish!: (page: NavigationQueryPage) => void;
    if (pending) api.getNavigationQueryPage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    else api.getNavigationQueryPage.mockResolvedValue({ entries: [{ row: oldRow }] } as NavigationQueryPage);
    const chip = <ThreadChip link={{ backend: "codex", threadId: THREAD_ID, title: "" }} onOpen={vi.fn()} />;
    const provider = (threads: NavigationThreadSummary[]) => <ThreadLinkProvider onShowThread={vi.fn()} threads={threads}>
      {chip}
    </ThreadLinkProvider>;
    const view = render(provider([]));
    await act(async () => {});
    view.rerender(provider([summary({ title: "New navigation title", threadStatus: "idle", model: "new-model" })]));
    view.rerender(provider([]));
    await act(async () => { if (pending) finish({ entries: [{ row: oldRow }] } as NavigationQueryPage); });
    expect(screen.getByRole("button", { name: "Open thread New navigation title" })).toBeInTheDocument();
    const card = await openCard();
    expect(card).toHaveTextContent("Idle");
    expect(card).toHaveTextContent("new-model");
    expect(card).not.toHaveTextContent("Running");
  });

  it("shows last-known offline facts from the viewer cache when the owner read fails", async () => {
    const row = { ...summary(), ref: { backend: "codex", threadId: THREAD_ID, ownerInstanceId: "lab" },
      federation: { ref: { backend: "codex", threadId: THREAD_ID, target: { scope: "remote", instanceId: "lab" } },
        instanceLabel: "Lab", peerStatus: "disconnected" } } as NavigationRow;
    api.getNavigationQueryPage.mockImplementation(async (request) => {
      if (request.federationTarget) throw new Error("Peer unavailable");
      return { entries: [{ row }] } as NavigationQueryPage;
    });
    renderChip({ instanceId: "lab", instanceLabel: "Lab" }, []);
    const card = await openCard();
    expect(card).toHaveTextContent("offline · last known");
    expect(card).toHaveTextContent("gpt-6.1-sol");
    expect(card).toHaveTextContent("Full Access");
    expect(card).not.toHaveTextContent("not found");
  });

  it("shows a loaded thread's settings, family cost and timeline", async () => {
    renderChip({}, [summary()]);
    const card = await openCard();

    expect(card).toHaveClass("pr-status-card", "thread-info-card");
    expect(card).toHaveTextContent("Archived worktree cleanup flake");
    expect(card).toHaveTextContent("This machine");
    expect(card).toHaveTextContent(THREAD_ID);
    expect(card).toHaveTextContent("fix/archived-worktree-reaudit");
    expect(card).toHaveTextContent("Idle");
    expect(card).toHaveTextContent("OpenAI");
    expect(card).toHaveTextContent("gpt-6.1-sol · xhigh");
    expect(card).toHaveTextContent("Full Access");
    expect(card).toHaveTextContent("$9.03");
    expect(card).toHaveTextContent("with 2 sub-threads");
    expect(card).toHaveTextContent("$3.16");
    expect(card).toHaveTextContent("11h ago");
    expect(card).toHaveTextContent("18m ago");
    expect(screen.getByRole("button", { name: /^Open thread/ }))
      .toHaveAttribute("aria-describedby", card.id);
    // A loaded row needs no navigation read.
    expect(api.getNavigationQueryPage).not.toHaveBeenCalled();
    expect(api.readThreadFamilyPricing).toHaveBeenCalledWith({ backend: "codex", threadId: THREAD_ID });
  });

  it("shows the project first under the title", async () => {
    renderChip({}, [summary({
      projectKey: "/repos/PwrSuiteLab-wt",
      linkedDirectories: [
        { id: "docs", label: "docs.pwragent.ai", path: "/repos/docs", kind: "local" },
        { id: "lab", label: "PwrSuiteLab", path: "/repos/PwrSuiteLab", worktreePath: "/repos/PwrSuiteLab-wt", kind: "worktree" },
      ],
    })]);
    const card = await openCard();

    const title = card.querySelector(".pr-status-card__title");
    expect(title?.nextElementSibling).toHaveClass("thread-info-card__project");
    expect(title?.nextElementSibling).toHaveTextContent(/^PwrSuiteLab \+ docs\.pwragent\.ai$/);
  });

  it("counts the folders past the first attached one", async () => {
    renderChip({}, [summary({
      projectKey: "/repos/PwrAgnt",
      linkedDirectories: ["PwrAgnt", "docs.pwragent.ai", "PwrSnap", "PwrGit"].map((label) => (
        { id: label, label, path: `/repos/${label}`, kind: "local" as const })),
    })]);
    const card = await openCard();

    expect(card.querySelector(".thread-info-card__project"))
      .toHaveTextContent(/^PwrAgnt \+ docs\.pwragent\.ai, 2 more$/);
  });

  it("marks a capped folder list on both cards", () => {
    // The owner sends at most 16 folders. A 17-folder thread arrives with 16
    // and the cut flag; neither card may present 16 as the total.
    const labels = Array.from({ length: 16 }, (_, index) => `repo-${index}`);
    const thread = {
      ...summary({
        projectKey: "/repos/repo-0",
        linkedDirectories: labels.map((label) => ({ id: label, label, path: `/repos/${label}`, kind: "local" as const })),
      }),
      linkedDirectoriesTruncated: true,
    } as NavigationThreadSummary;
    const info = { facts: threadInfoFacts(thread), factsState: "ready" as const, cost: { state: "idle" as const } };
    const link = { backend: "codex" as const, threadId: THREAD_ID, title: "" };

    const chip = render(<ThreadInfoCard info={info} label="Chip" link={link} />);
    expect(chip.container.querySelector(".thread-info-card__project"))
      .toHaveTextContent(/^repo-0 \+ repo-1, 14\+ more$/);
    chip.unmount();

    const row = threadInfoRowFacts(thread, { backendLabel: "Codex", machine: { label: "M5 Max", local: true } });
    const rowCard = render(<ThreadInfoCard info={info} label="Row" link={link} row={row} />);
    const folder = rowCard.container.querySelector("[data-fact='folder']");
    expect(folder).toHaveTextContent(/16\+ folders/);
    expect(folder?.getAttribute("data-tooltip")?.split("\n").at(-1)).toBe("More folders not listed");
  });

  it("reads a peer thread the window has not loaded from its owner", async () => {
    const ownerPage = { entries: [{ row: {
      ref: { backend: "codex", threadId: THREAD_ID, ownerInstanceId: "lab" },
      id: THREAD_ID, source: "codex", title: "Archived worktree cleanup flake", titleSource: "generated",
      threadStatus: "active", model: "gpt-6.1-sol", reasoningEffort: "high", executionMode: "default",
      linkedDirectories: [], inbox: { unread: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    } as unknown as NavigationRow }] } as unknown as NavigationQueryPage;
    let finishPassive!: (page: NavigationQueryPage) => void;
    const passivePage = new Promise<NavigationQueryPage>((resolve) => { finishPassive = resolve; });
    api.getNavigationQueryPage.mockImplementation(({ readReason }) =>
      readReason === "demand" ? Promise.resolve(ownerPage) : passivePage);
    api.readThreadFamilyPricing.mockResolvedValueOnce(family([member({ self: true, totalCostMicros: 840_000 })]));
    renderChip({ instanceId: "lab", instanceLabel: "lab-mini / default" }, []);
    try {
      const card = await openCard();

      expect(api.getNavigationQueryPage).toHaveBeenCalledWith(expect.objectContaining({
        consumer: "exact-link", readReason: "demand",
        inventory: "owner", federationTarget: { scope: "remote", instanceId: "lab" },
        query: { kind: "exact", identities: [{ backend: "codex", threadId: THREAD_ID }] },
      }));
      expect(api.readThreadFamilyPricing).toHaveBeenCalledWith({
        backend: "codex", threadId: THREAD_ID, federationTarget: { scope: "remote", instanceId: "lab" },
      });
      expect(card).toHaveTextContent("lab-mini / default");
      expect(card).toHaveTextContent("Running");
      expect(card).toHaveTextContent("Default Access");
      expect(card).toHaveTextContent("$0.84");
      expect(card).toHaveTextContent("this thread");
    } finally {
      await act(async () => finishPassive(ownerPage));
    }
  });

  it("shows a local archived thread that is absent from the active inventory", async () => {
    api.getNavigationSelectedDetail.mockImplementation(async ({ ref, lookup }) => ({
      protocol: 2, ref, lookup, revision: "archived", readiness: "ready", identity: "archived", thread: summary(),
    }));
    renderChip({}, []);
    await waitFor(() => expect(api.getNavigationQueryPage).toHaveBeenCalledOnce());
    expect(api.getNavigationSelectedDetail).not.toHaveBeenCalled();
    const card = await openCard();

    expect(card).toHaveTextContent("This machine");
    expect(card).toHaveTextContent("Archived");
    expect(card).toHaveTextContent("Provider");
    expect(card).not.toHaveTextContent("not found");
  });

  it("says when the local owner cannot find the thread", async () => {
    renderChip({}, []);
    const card = await openCard();

    expect(card).toHaveTextContent("not found");
    expect(card).toHaveTextContent("Thread not found on this machine.");
    expect(card).not.toHaveTextContent("Provider");
  });

  it("does not call a thread missing when the read fails", async () => {
    api.getNavigationQueryPage.mockRejectedValue(new Error("offline"));
    renderChip({}, []);
    const card = await openCard();

    expect(card).not.toHaveTextContent("not found");
    expect(card).toHaveTextContent("Provider");
    expect(api.getNavigationQueryPage).toHaveBeenCalledWith(expect.objectContaining({ readReason: "demand" }));
  });

  it("leaves archive coverage failures unknown and retries the next hover", async () => {
    api.getNavigationSelectedDetail.mockImplementationOnce(async ({ ref, lookup }) => ({
      protocol: 2, ref, lookup, revision: "failed", readiness: "failed", identity: "unresolved",
    })).mockImplementationOnce(async ({ ref, lookup }) => ({
      protocol: 2, ref, lookup, revision: "archived", readiness: "ready", identity: "archived", thread: summary(),
    }));
    renderChip({}, []);
    expect(await openCard()).not.toHaveTextContent("not found");
    await act(async () => { fireEvent.blur(screen.getByRole("button", { name: /^Open thread/ })); });
    expect(await openCard()).toHaveTextContent("Archived");
    expect(api.getNavigationSelectedDetail).toHaveBeenCalledTimes(2);
  });

  it("opens no card and reads nothing when a click focuses the chip", async () => {
    renderChip({}, [summary()]);
    const chip = screen.getByRole("button", { name: /^Open thread/ });
    await act(async () => {
      fireEvent.pointerDown(chip);
      fireEvent.focus(chip);
      await Promise.resolve();
    });

    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(api.readThreadFamilyPricing).not.toHaveBeenCalled();
  });
});

describe("ThreadInfoCard row accessibility invariants", () => {
  it("preserves WCAG 2.5.3 Label in Name across default, folder-copied, branch-copied, and reset states", () => {
    vi.useFakeTimers();
    try {
      const onCopyFolder = vi.fn();
      const onCopyBranch = vi.fn();
      const { container } = render(
        <ThreadInfoCard
          link={{ backend: "codex", threadId: THREAD_ID, title: "" }}
          label="Thread title"
          info={{
            facts: threadInfoFacts(summary()),
            factsState: "ready",
            cost: { state: "idle" },
          }}
          row={{
            backendLabel: "Codex",
            folders: [
              { label: "PwrAgnt", path: "/worktrees/a/PwrAgnt", kind: "worktree" },
              { label: "docs", path: "/src/docs", kind: "local" },
            ],
            machine: { label: "This machine", local: true },
            branch: { name: "feat/sidebar-card", kind: "worktree" },
            todos: { count: 2, noun: "to-do", lead: "Verify copy state", unread: 1 },
          }}
          onCopyFolder={onCopyFolder}
          onCopyBranch={onCopyBranch}
          onShowTodos={vi.fn()}
        />,
      );

      expect(checkLabelContentNameMatch(container)).toEqual([]);

      const folderButton = container.querySelector<HTMLButtonElement>("button[data-fact='folder']")!;
      fireEvent.click(folderButton);
      expect(onCopyFolder).toHaveBeenCalledTimes(1);
      expect(folderButton).toHaveTextContent("Copied");
      expect(checkLabelContentNameMatch(container)).toEqual([]);

      const branchButton = container.querySelector<HTMLButtonElement>("button[data-fact='branch']")!;
      fireEvent.click(branchButton);
      expect(onCopyBranch).toHaveBeenCalledTimes(1);
      expect(branchButton).toHaveTextContent("Copied");
      expect(checkLabelContentNameMatch(container)).toEqual([]);

      act(() => {
        vi.advanceTimersByTime(1200);
      });
      expect(branchButton).not.toHaveTextContent("Copied");
      expect(checkLabelContentNameMatch(container)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ThreadInfoCard messaging and hidden values", () => {
  const topic = {
    bindingId: "binding-tg-1",
    platform: "telegram",
    conversationKind: "topic",
    conversationTitle: "Git worktree sharing — research",
    parentTitle: "PwrAgent M5 Group",
  } as const;
  const channel = {
    bindingId: "binding-sl-1",
    platform: "slack",
    conversationKind: "channel",
    conversationTitle: "release-train",
  } as const;

  function renderRowCard(pointedFact?: Parameters<typeof ThreadInfoCard>[0]["pointedFact"]) {
    const thread = summary({ messagingBindings: [topic, channel] });
    const row = threadInfoRowFacts(thread, {
      backendLabel: "Codex",
      machine: { label: "M5 Max", local: true },
    });
    return render(
      <ThreadInfoCard
        link={{ backend: "codex", threadId: THREAD_ID, title: "" }}
        label="Thread title"
        info={{ facts: threadInfoFacts(thread), factsState: "ready", cost: { state: "idle" } }}
        row={{
          ...row,
          folders: [
            { label: "PwrAgnt", path: "/Users/me/.pwragent/worktrees/mxg8z412/PwrAgnt", kind: "worktree" },
            { label: "docs", path: "/Users/me/src/docs", kind: "local" },
          ],
        }}
        pointedFact={pointedFact}
        onCopyFolder={vi.fn()}
      />,
    );
  }

  it("lists each binding in full, with its labelled details as the row's tooltip", () => {
    const { container } = renderRowCard();
    const rows = container.querySelectorAll<HTMLElement>("[data-fact^='messaging:']");
    expect([...rows].map((row) => row.dataset.fact)).toEqual([
      "messaging:binding-tg-1",
      "messaging:binding-sl-1",
    ]);
    // Nothing elided: the chip's "Git worktree shari…" is the whole name here.
    expect(rows[0]).toHaveTextContent("PwrAgent M5 Group / Git worktree sharing — research topic");
    expect(rows[0]).toHaveAttribute(
      "data-tooltip",
      "Telegram\nType: SuperGroup topic\nSuperGroup: PwrAgent M5 Group\nTopic: Git worktree sharing — research",
    );
    expect(rows[0]).toHaveClass("tooltip-target");
    expect(rows[0]).not.toHaveAttribute("data-tooltip-if-clipped");
    expect(rows[1]).toHaveTextContent("#release-train channel");
    expect(checkLabelContentNameMatch(container)).toEqual([]);
  });

  it("marks the binding row its pointed-at chip answers for, and only that one", () => {
    const { container } = renderRowCard("messaging:binding-sl-1");
    expect(container.querySelector("[data-fact='messaging:binding-sl-1']"))
      .toHaveClass("thread-info-card__fact--pointed");
    expect(container.querySelector("[data-fact='messaging:binding-tg-1']"))
      .not.toHaveClass("thread-info-card__fact--pointed");
  });

  it("shows the folder paths the card never prints, and repeats clipped values only when clipped", () => {
    const { container } = renderRowCard();
    const folder = container.querySelector<HTMLElement>("[data-fact='folder']")!;
    expect(folder).toHaveAttribute(
      "data-tooltip",
      "/Users/me/.pwragent/worktrees/mxg8z412/PwrAgnt\n/Users/me/src/docs",
    );
    expect(folder).not.toHaveAttribute("data-tooltip-if-clipped");
    const branch = container.querySelector<HTMLElement>("[data-fact='branch']")!;
    expect(branch).toHaveAttribute("data-tooltip", "fix/archived-worktree-reaudit");
    expect(branch).toHaveAttribute("data-tooltip-if-clipped");
    expect(branch.querySelector("[data-tooltip-clip]")).toHaveTextContent("fix/archived-worktree-reaudit");
    const title = container.querySelector<HTMLElement>(".pr-status-card__title")!;
    expect(title).toHaveAttribute("data-tooltip-if-clipped");
    expect(title).toHaveAttribute("data-tooltip-clip");
  });
});

describe("ThreadInfoCard row marks", () => {
  function renderMarks(
    extra: Partial<Parameters<typeof threadInfoRowFacts>[1]> & {
      continueAfter?: NonNullable<Parameters<typeof ThreadInfoCard>[0]["row"]>["continueAfter"];
      woke?: boolean;
    },
    onManageContinueAfter = vi.fn(),
  ) {
    const { continueAfter, woke, ...options } = extra;
    const thread = summary({
      lock: {
        lockedAt: 0,
        source: "handoff",
        note: "Audit fixes first",
        continuation: { instanceId: "peer", backend: "codex", threadId: "t2", handoffId: "h", instanceLabel: "Lab Mac", movedAt: 0 },
      },
    });
    const row = threadInfoRowFacts(thread, {
      backendLabel: "Codex",
      machine: { label: "M5 Max", local: true },
      ...options,
    });
    const view = render(
      <ThreadInfoCard
        link={{ backend: "codex", threadId: THREAD_ID, title: "" }}
        label="Thread title"
        info={{ facts: threadInfoFacts(thread), factsState: "ready", cost: { state: "idle" } }}
        row={{ ...row, ...(continueAfter ? { continueAfter } : {}), ...(woke ? { woke } : {}) }}
        onManageContinueAfter={onManageContinueAfter}
      />,
    );
    return { ...view, onManageContinueAfter };
  }

  it("says what Continue After waits on, keeps the full list as its tooltip, and opens the dialog", () => {
    const { container, onManageContinueAfter } = renderMarks({
      continueAfter: {
        after: true,
        lead: "Fix telemetry advisor",
        more: 2,
        status: "0 of 3",
        alert: false,
        details: "Continue after all of:\n○ Fix telemetry advisor finishes its turn",
      },
    });
    const row = container.querySelector<HTMLButtonElement>("button[data-fact='continueAfter']")!;
    expect(row).toHaveTextContent("After Fix telemetry advisor +2 0 of 3");
    expect(row).toHaveAccessibleName("After Fix telemetry advisor +2, 0 of 3. Manage Continue After");
    // The card never prints the prerequisites, so the tooltip always shows.
    expect(row).toHaveAttribute("data-tooltip", "Continue after all of:\n○ Fix telemetry advisor finishes its turn");
    expect(row).not.toHaveAttribute("data-tooltip-if-clipped");
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    fireEvent.click(row);
    expect(onManageContinueAfter).toHaveBeenCalledTimes(1);
  });

  it("flags a delivery to review in the Continue After row", () => {
    const { container } = renderMarks({
      continueAfter: { after: false, lead: "Delivery needs review", more: 0, status: "Check delivery", alert: true, details: "1 delivery needs review." },
    });
    const row = container.querySelector<HTMLElement>("[data-fact='continueAfter']")!;
    expect(row).toHaveTextContent("Delivery needs review Check delivery");
    expect(row.querySelector(".thread-info-card__fact-meta--unread")).toHaveTextContent("Check delivery");
  });

  it.each([
    ["held", "Message held: open the thread to retry or delete it"],
    ["scheduled", "Message scheduled to send"],
    ["queued", "Message queued to send"],
  ] as const)("says what the %s message is waiting for", (queue, text) => {
    const { container } = renderMarks({ queue });
    expect(container.querySelector("[data-fact='queue']")).toHaveTextContent(text);
  });

  it("shows the draft, the wake, the lock note, the move and a running command", () => {
    const { container } = renderMarks({ draft: true, commandRunning: true, woke: true });
    expect(container.querySelector("[data-fact='draft']")).toHaveTextContent("Unsent text in the composer");
    expect(container.querySelector("[data-fact='woke']")).toHaveTextContent("Woke from snooze");
    expect(container.querySelector("[data-fact='lock']")).toHaveTextContent("Audit fixes first locked");
    expect(container.querySelector("[data-fact='moved']")).toHaveTextContent("Moved to Lab Mac");
    expect(container.querySelector(".thread-info-card__eyebrow-text")).toHaveTextContent("command running");
  });
});

it.each(["directory", "mode", "focus"])("invalidates effective grants on %s and rejects late reads", async (change) => {
  const pending = Promise.withResolvers<string[]>();
  const readWorkerGrants = vi.fn().mockResolvedValueOnce(["first"])
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(["current"]);
  const unsubscribe = vi.fn();
  let invalidate = () => {};
  Object.assign(api, {
    readWorkerGrants,
    onPersonaDirectoryChanged(listener: () => void) {
      invalidate = listener;
      return unsubscribe;
    },
  });
  const link = { backend: "codex" as const, threadId: THREAD_ID, title: "" };
  function card(executionMode: "full-access" | "default") {
    const info = {
      facts: threadInfoFacts(summary({ executionMode })), factsState: "ready" as const, cost: { state: "idle" as const },
    };
    return <ThreadInfoCard info={info} label="Chip" link={link} />;
  }
  const view = render(card("full-access"));
  await screen.findByText("first");
  if (change === "directory") act(() => invalidate());
  if (change === "mode") view.rerender(card("default"));
  if (change === "focus") fireEvent.focus(window);
  expect(screen.getByText("first")).toBeVisible();
  expect(readWorkerGrants).toHaveBeenCalledTimes(2);
  act(() => invalidate());
  await screen.findByText("current");
  await act(async () => { pending.resolve(["obsolete"]); });
  expect(screen.queryByText("obsolete")).toBeNull();
  expect(screen.getByText("current")).toBeVisible();
  readWorkerGrants.mockRejectedValueOnce(new Error("owner unavailable"));
  act(() => invalidate());
  await waitFor(() => expect(screen.queryByText("Effective grants")).toBeNull());
  view.unmount();
  expect(unsubscribe).toHaveBeenCalled();
  fireEvent.focus(window);
  expect(readWorkerGrants).toHaveBeenCalledTimes(4);
});
