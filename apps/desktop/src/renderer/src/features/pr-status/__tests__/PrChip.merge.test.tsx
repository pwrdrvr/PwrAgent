import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NavigationThreadSummary,
  PrSummary,
  ThreadPullRequestMergeTarget,
} from "@pwragent/shared/contracts/navigation";
import type { CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import type {
  ManageThreadDependenciesResponse,
  ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ThreadLinkProvider } from "../../../lib/thread-links";
import { AppNoticeToast, type AppNoticeToastNotice } from "../../notifications/AppNoticeToast";
import { ThreadChip } from "../../thread-detail/ThreadChip";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { PrChip } from "../PrChip";
import { PullRequestMergeProvider, useThreadPullRequestMerge, type PullRequestMergeService } from "../pull-request-merge-context";

/**
 * The sidebar card's merge, as the design has it: the pill runs the
 * project's method, the chevron lists only what the repository allows, every
 * path asks first, a pick from the list becomes the project's, a held or
 * draft PR offers nothing to click, and a peer's thread merges on its owner.
 */
const THREAD = { backend: "codex", threadId: "thread-a" } as const;

function pr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 11,
    org: "acme",
    repo: "orbit",
    title: "Change 11",
    url: "https://github.com/acme/orbit/pull/11",
    baseRefName: "main",
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    allowedMergeMethods: ["squash", "rebase"],
    ...overrides,
  };
}

function hold(): ThreadDependency {
  return {
    id: "hold", backend: "codex", threadId: "thread-b", holdMerge: true, status: "waiting",
    mode: "all", onFailure: "notify", deliver: "operator", createdAt: 1, updatedAt: 1, evidence: [],
    conditions: [{ backend: "codex", threadId: "", when: "marked_done", subject: "Lab validation" }],
  };
}

function api(options: { remembered?: "squash" | "rebase" | "merge"; held?: boolean } = {}) {
  return {
    readThreadPullRequestMerge: vi.fn(async () => ({
      ...(options.remembered ? { remembered: options.remembered } : {}),
      fallback: "squash" as const,
    })),
    mergeThreadPullRequest: vi.fn(async () => ({ summary: "Squash-merged #11" })),
    manageThreadDependencies: vi.fn(async (): Promise<ManageThreadDependenciesResponse> => ({
      dependencies: [],
      mergeHolds: options.held ? [hold()] : [],
    })),
    onAgentEvent: () => () => {},
  };
}

/** A thread whose PR #11 tops a GitHub stack with #9 and #10 still open below it. */
function stackedThread(openBelow: number[] | null = [9, 10]): NavigationThreadSummary {
  const member: CompactStackMembership = {
    key: "stack:github.com:acme/orbit:main", name: "Orbit", inferred: false, position: 3, count: 3,
    repository: "github.com:acme/orbit", number: 11, health: "in_sync", hasOpenPr: true, trunk: "main",
    githubStack: 4402, ...(openBelow ? { openBelow } : {}),
  };
  return { ...THREAD, stackMemberships: [member] } as unknown as NavigationThreadSummary;
}

function renderChip(
  summary: PrSummary,
  desktopApi: ReturnType<typeof api>,
  thread: ThreadPullRequestMergeTarget = THREAD,
  stackThread?: NavigationThreadSummary,
) {
  const merge = vi.fn<PullRequestMergeService["merge"]>(async () => true);
  const service: PullRequestMergeService = { api: desktopApi as unknown as DesktopApi, merge };
  render(
    <aside className="sidebar">
      <PrChip
        pr={summary}
        showRepoPrefix={false}
        onOpen={vi.fn()}
        onDetach={vi.fn()}
        cardActions
        merge={{ thread, service }}
        {...(stackThread ? { stackThread } : {})}
      />
    </aside>,
  );
  return { merge };
}

async function openCard(): Promise<HTMLElement> {
  fireEvent.mouseEnter(screen.getByRole("button", { name: /Open acme\/orbit#11 / }));
  await act(async () => { vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS); });
  // The method and the holds arrive from main.
  await act(async () => {});
  return screen.getByRole("tooltip");
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PrChip sidebar card merge", () => {
  it("runs the remembered method from the pill, after asking, without remembering again", async () => {
    const { merge } = renderChip(pr(), api({ remembered: "rebase" }));
    const card = await openCard();
    fireEvent.click(within(card).getByText("Rebase merge"));
    expect(within(card).getByText("Rebase and merge #11 into main?")).toBeInTheDocument();
    expect(merge).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(within(card).getByText("Rebase and merge"));
    });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({
      thread: THREAD, method: "rebase", rememberMethod: false,
    }));
  });

  // The confirming click lands where the first one did: the confirm button
  // takes the pill label's place at the merge row's right edge, the question
  // opens above the row, and nothing below the row changes, so a card pinned
  // to the window's bottom edge grows upward around a row that stays put.
  it("asks from the same row, in the same place, with nothing below it moving", async () => {
    renderChip(pr(), api());
    const card = await openCard();
    const row = card.querySelector<HTMLElement>(".pr-status-card__merge-row")!;
    const lastButton = () => {
      const buttons = row.querySelectorAll("button");
      return buttons[buttons.length - 1]!;
    };
    const below = () => {
      const out: string[] = [];
      for (let next = row.nextElementSibling; next; next = next.nextElementSibling) out.push(next.outerHTML);
      return out;
    };
    const idleBelow = below();
    expect(lastButton()).toHaveTextContent("Squash merge");

    fireEvent.click(lastButton());
    expect(card.querySelector(".pr-status-card__merge-row")).toBe(row);
    expect(within(row).getByText("Cancel")).toBeInTheDocument();
    expect(lastButton()).toHaveTextContent("Squash merge");
    expect(below()).toEqual(idleBelow);
    const question = within(card).getByText("Squash merge #11 into main?");
    expect(row.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

    fireEvent.click(within(row).getByText("Cancel"));
    expect(card.querySelector(".pr-status-card__merge-row")).toBe(row);
    expect(below()).toEqual(idleBelow);
  });

  it("lists only the repository's methods, and a pick from the list is remembered", async () => {
    const { merge } = renderChip(pr(), api());
    const card = await openCard();
    fireEvent.click(within(card).getByLabelText("Merge options"));
    expect(within(card).getByText("Squash and merge")).toBeInTheDocument();
    expect(within(card).getByText("Rebase and merge")).toBeInTheDocument();
    expect(within(card).queryByText("Create a merge commit")).toBeNull();

    fireEvent.click(within(card).getByText("Rebase and merge"));
    await act(async () => {
      fireEvent.click(within(card).getByText("Rebase and merge", { selector: "button" }));
    });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ method: "rebase", rememberMethod: true }));
  });

  it("says a GitHub stack's merge lands the open layers below, and sends that choice", async () => {
    // The PR's base is the layer below; GitHub lands the whole stack on its trunk.
    const { merge } = renderChip(pr({ baseRefName: "layer-10" }), api(), THREAD, stackedThread());
    const card = await openCard();
    fireEvent.click(within(card).getByText("Squash merge 3 PRs"));
    expect(within(card).getByText("Squash merge 3 PRs from its GitHub stack into main?")).toBeInTheDocument();
    expect(within(card).getByText(
      "#9 and #10 below #11 in its GitHub stack are still open. GitHub merges them first, then #11.",
    )).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(card).getByText("Squash merge 3 PRs", { selector: "button" }));
    });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ method: "squash", mergeOpenLayersBelow: [9, 10] }));
  });

  it("offers one PR's merge when nothing below it in its GitHub stack is open", async () => {
    const { merge } = renderChip(pr(), api(), THREAD, stackedThread(null));
    const card = await openCard();
    fireEvent.click(within(card).getByText("Squash merge"));
    expect(within(card).getByText("Squash merge #11 into main?")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(card).getByText("Squash merge", { selector: "button" }));
    });
    expect(merge.mock.calls[0]![0]).not.toHaveProperty("mergeOpenLayersBelow");
  });

  it("asks a peer's thread to merge the layers below first, with nothing to click", async () => {
    const owner = { scope: "remote", instanceId: "peer-a" } as const;
    const { merge } = renderChip(pr(), api(), { ...THREAD, federationTarget: owner }, stackedThread());
    const card = await openCard();
    expect(within(card).getByText("#9 and #10 below #11 in its GitHub stack are still open. Merge them first."))
      .toBeInTheDocument();
    expect(within(card).queryByText(/^Squash merge/)).toBeNull();
    expect(merge).not.toHaveBeenCalled();
  });

  it("goes back to the pill on Cancel without merging", async () => {
    const { merge } = renderChip(pr(), api());
    const card = await openCard();
    fireEvent.click(within(card).getByText("Squash merge"));
    fireEvent.click(within(card).getByText("Cancel"));
    expect(within(card).getByText("Squash merge")).toBeInTheDocument();
    expect(merge).not.toHaveBeenCalled();
  });

  it("says what a held merge waits for and offers no merge", async () => {
    renderChip(pr(), api({ held: true }));
    const card = await openCard();
    expect(within(card).getByText("Merge waits for Lab validation")).not.toHaveAttribute("title");
    expect(within(card).queryByText("Squash merge")).toBeNull();
  });

  it("reads nothing and offers nothing for a draft", async () => {
    const desktopApi = api();
    renderChip(pr({ reviewState: "draft" }), desktopApi);
    const card = await openCard();
    expect(within(card).getByText("Copy URL")).toBeInTheDocument();
    expect(within(card).queryByText(/merge/i)).toBeNull();
    expect(desktopApi.readThreadPullRequestMerge).not.toHaveBeenCalled();
    expect(desktopApi.manageThreadDependencies).not.toHaveBeenCalled();
  });

  it("describes only the denied merge permission and offers no action", async () => {
    const desktopApi = api();
    renderChip(pr({ viewerCanMerge: false }), desktopApi);
    const card = await openCard();
    expect(within(card).getByText("Copy URL")).toBeInTheDocument();
    expect(within(card).getByText("No merge permission")).toBeInTheDocument();
    expect(card.querySelector(".pr-status-card__merge-row button")).toBeNull();
    expect(desktopApi.readThreadPullRequestMerge).not.toHaveBeenCalled();
    expect(desktopApi.manageThreadDependencies).not.toHaveBeenCalled();
  });

  it("offers GitLab MR merge methods without rebase, and GitLab merge trains", async () => {
    const gitlabPr = pr({
      provider: "gitlab.com",
      url: "https://gitlab.com/acme/orbit/-/merge_requests/11",
      allowedMergeMethods: undefined,
      viewerCanMerge: true,
    });
    const { merge } = renderChip(gitlabPr, api({ remembered: "rebase" }));
    const card = await openCard();
    // Remembered GitHub rebase falls back to GitLab's squash.
    fireEvent.click(within(card).getByLabelText("Merge options"));
    expect(within(card).getByText("Squash and merge")).toBeInTheDocument();
    expect(within(card).getByText("Create a merge commit")).toBeInTheDocument();
    expect(within(card).queryByText("Rebase and merge")).toBeNull();

    fireEvent.click(within(card).getByText("Squash and merge"));
    await act(async () => {
      fireEvent.click(within(card).getByText("Squash merge", { selector: "button" }));
    });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({
      thread: THREAD, method: "squash", rememberMethod: true,
    }));

    cleanup();
    renderChip({
      ...gitlabPr,
      mergeQueue: { kind: "merge_train", state: "not_queued" },
    }, api());
    const trainCard = await openCard();
    fireEvent.click(within(trainCard).getByText("Add to merge train"));
    expect(within(trainCard).getByText("Add #11 to the merge train for main?")).toBeInTheDocument();
    expect(within(trainCard).getByText("Add to merge train", { selector: "button" })).toBeInTheDocument();
  });

  it("offers the queue, without a method list, when the base branch requires one", async () => {
    renderChip(pr({ mergeQueue: { kind: "merge_queue", state: "not_queued" } }), api());
    const card = await openCard();
    fireEvent.click(within(card).getByText("Add to merge queue"));
    expect(within(card).getByText("Add #11 to the merge queue for main?")).toBeInTheDocument();
    expect(within(card).queryByLabelText("Merge options")).toBeNull();
  });

  it("says a queued GitHub stack merge lands the open layers below, and sends that choice", async () => {
    const { merge } = renderChip(
      pr({ baseRefName: "layer-10", mergeQueue: { kind: "merge_queue", state: "not_queued" } }),
      api(), THREAD, stackedThread(),
    );
    const card = await openCard();
    fireEvent.click(within(card).getByText("Add 3 PRs to merge queue"));
    expect(within(card).getByText("Add 3 PRs from its GitHub stack to the merge queue for main?")).toBeInTheDocument();
    expect(within(card).getByText(
      "#9 and #10 below #11 in its GitHub stack are still open. GitHub merges them first, then #11.",
    )).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(card).getByText("Add 3 PRs to queue"));
    });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ mergeOpenLayersBelow: [9, 10] }));
  });
});

describe("PrChip card merge on a peer's thread", () => {
  it("reads the method and holds from the owner, and merges there", async () => {
    const owner = { scope: "remote", instanceId: "peer-a" } as const;
    const desktopApi = api({ remembered: "rebase" });
    const { merge } = renderChip(pr(), desktopApi, { ...THREAD, federationTarget: owner });
    const card = await openCard();
    expect(desktopApi.readThreadPullRequestMerge).toHaveBeenCalledWith({ ...THREAD, federationTarget: owner });
    expect(desktopApi.manageThreadDependencies).toHaveBeenCalledWith(expect.objectContaining({
      action: "list", ...THREAD, federationTarget: owner,
    }));

    fireEvent.click(within(card).getByText("Rebase merge"));
    await act(async () => {
      fireEvent.click(within(card).getByText("Rebase and merge"));
    });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({
      thread: { ...THREAD, federationTarget: owner }, method: "rebase",
    }));
  });
});

describe("PullRequestMergeProvider", () => {
  it("reports the merge's result as a toast, success or failure", async () => {
    const desktopApi = api();
    const showNotice = vi.fn();
    let service: PullRequestMergeService | undefined;
    const { usePullRequestMergeService } = await import("../pull-request-merge-context");
    function Probe() {
      service = usePullRequestMergeService();
      return null;
    }
    render(
      <PullRequestMergeProvider desktopApi={desktopApi as unknown as DesktopApi} showNotice={showNotice}>
        <Probe />
      </PullRequestMergeProvider>,
    );
    await expect(service!.merge({ thread: THREAD, pr: pr(), method: "squash", rememberMethod: false })).resolves.toBe(true);
    expect(showNotice).toHaveBeenLastCalledWith(expect.objectContaining({
      tone: "success", title: "Squash-merged #11", message: "Change 11",
      threadLink: expect.objectContaining({ backend: "codex", threadId: "thread-a" }),
      pullRequest: pr(),
    }));
    // A PR whose title has not loaded names its repository instead.
    await service!.merge({ thread: THREAD, pr: pr({ title: "" }), method: "squash", rememberMethod: false });
    expect(showNotice.mock.lastCall?.[0].message).toBe("acme/orbit");

    // A peer's thread names its owner, which main sends the merge to.
    const owner = { scope: "remote", instanceId: "peer-a" } as const;
    await service!.merge({ thread: { ...THREAD, federationTarget: owner }, pr: pr(), method: "squash", rememberMethod: false });
    expect(desktopApi.mergeThreadPullRequest).toHaveBeenLastCalledWith({
      ...THREAD, federationTarget: owner, url: pr().url, method: "squash", rememberMethod: false,
    });

    desktopApi.mergeThreadPullRequest.mockRejectedValueOnce(
      new Error("Error invoking remote method 'thread-pull-request:merge': Error: gh pr merge failed: not mergeable"),
    );
    await expect(service!.merge({ thread: THREAD, pr: pr(), method: "squash", rememberMethod: false })).resolves.toBe(false);
    // The toast names the thread and PR as chips, not as a repeated repo line.
    const failure = showNotice.mock.lastCall?.[0];
    expect(failure).toMatchObject({
      tone: "error", title: "Could not merge #11", message: "gh pr merge failed: not mergeable",
      threadLink: { backend: "codex", threadId: "thread-a" },
      pullRequest: pr(),
    });
    expect(failure).not.toHaveProperty("detail");
    // A peer's thread chip names the owner it lives on.
    desktopApi.mergeThreadPullRequest.mockRejectedValueOnce(new Error("not mergeable"));
    await service!.merge({ thread: { ...THREAD, federationTarget: owner }, pr: pr(), method: "squash", rememberMethod: false });
    expect(showNotice.mock.lastCall?.[0].threadLink).toMatchObject({ threadId: "thread-a", instanceId: "peer-a" });
  });

  it.each([
    { title: "Release checklist", titleSource: "explicit", expected: "Release checklist" },
    { title: "Prepare release notes", titleSource: "derived", expected: "Prepare release notes" },
    { title: THREAD.threadId, titleSource: "fallback", expected: "Old checklist" },
  ] as const)("resolves the $titleSource merge title with an off-page chip still mounted", async ({ title, titleSource, expected }) => {
    const owner = { scope: "remote", instanceId: "peer-a" } as const;
    const thread: NavigationThreadSummary = {
      source: THREAD.backend, id: THREAD.threadId, title, titleSource,
      linkedDirectories: [], inbox: { inInbox: true },
      federation: {
        ref: { ...THREAD, target: owner }, instanceLabel: "Build Mac",
        capabilities: ["thread_pull_request_merge_v1", "turn_control"],
      },
    };
    const desktopApi = api();
    const showNotice = vi.fn<(notice: AppNoticeToastNotice) => void>();
    const copyText = vi.fn(async () => undefined);
    const onOpen = vi.fn();
    const retained = { ...THREAD, instanceId: owner.instanceId, title: "Old checklist" };
    let ownerTitle = retained.title;
    const readPage = vi.fn(async () => ({
      entries: [{ row: { ...thread, ref: { ...THREAD, ownerInstanceId: owner.instanceId }, title: ownerTitle, titleSource: "explicit" } }],
    }));
    vi.stubGlobal("pwragent", { getNavigationQueryPage: readPage });
    desktopApi.mergeThreadPullRequest.mockRejectedValueOnce(new Error("Merge conflict"));
    function Card() {
      const merge = useThreadPullRequestMerge(thread);
      return <PrChip pr={pr()} showRepoPrefix={false} onOpen={onOpen} cardActions {...(merge ? { merge } : {})} />;
    }
    function view(rows: NavigationThreadSummary[], notice?: AppNoticeToastNotice) {
      return (
        <ThreadLinkProvider threads={rows} onShowThread={onOpen}>
          <ThreadChip link={retained} onOpen={onOpen} />
          <PullRequestMergeProvider desktopApi={desktopApi as unknown as DesktopApi} showNotice={showNotice}>
            <Card />
          </PullRequestMergeProvider>
          {notice && <AppNoticeToast notice={notice} desktopApi={{ copyText }} onOpenThread={onOpen} onDismiss={vi.fn()} />}
        </ThreadLinkProvider>
      );
    }
    const { rerender } = render(view([{ ...thread, title: retained.title }]));
    rerender(view([]));
    expect(screen.getByRole("button", { name: "Open thread Old checklist" })).toBeInTheDocument();
    const card = await openCard();
    fireEvent.click(within(card).getByText("Squash merge"));
    await act(async () => { fireEvent.click(within(card).getByText("Squash merge")); });
    expect(desktopApi.mergeThreadPullRequest).toHaveBeenCalledWith({
      ...THREAD, federationTarget: owner, url: pr().url, method: "squash", rememberMethod: false,
    });
    const notice = showNotice.mock.lastCall![0];
    expect(notice.threadLink).toMatchObject({
      ...THREAD, title: thread.title, titleSource: thread.titleSource,
      instanceId: owner.instanceId, instanceLabel: "Build Mac",
    });
    rerender(view([], notice));
    await act(async () => {});
    function expectNoticeTitle(label: string) {
      const toast = within(screen.getByRole("status"));
      fireEvent.click(toast.getByRole("button", { name: "Copy notice" }));
      expect(copyText).toHaveBeenLastCalledWith(expect.stringContaining(`Thread: ${label}\n`));
      expect(toast.getByRole("button", { name: `Open thread ${label}` })).toBeInTheDocument();
    }
    expectNoticeTitle(expected);
    const renamed: NavigationThreadSummary = { ...thread, title: "Ready to ship", titleSource: "explicit" };
    rerender(view([renamed], notice));
    expectNoticeTitle(renamed.title);
    rerender(view([], notice));
    expectNoticeTitle(renamed.title);

    // A fresh owner read can also rename the off-page thread without a navigation row.
    rerender(view([]));
    ownerTitle = "Owner confirmed release";
    vi.setSystemTime(Date.now() + 60_000);
    readPage.mockClear();
    rerender(view([], notice));
    await act(async () => {});
    expect(readPage).toHaveBeenCalledOnce();
    expectNoticeTitle(ownerTitle);
  });

  it("uses the latest thread label when confirming an already open merge card", async () => {
    const merge = vi.fn<PullRequestMergeService["merge"]>(async () => true);
    const service = { api: api() as unknown as DesktopApi, merge };
    const target = { ...THREAD, federationTarget: { scope: "remote", instanceId: "peer-a" } } as const;
    const original = { title: "First draft", titleSource: "derived", instanceLabel: "Build Mac" } as const;
    const renamed = { title: "Release checklist", titleSource: "explicit", instanceLabel: "Release Mac" } as const;
    function view(threadLink: typeof original | typeof renamed) {
      return <PrChip pr={pr()} showRepoPrefix={false} onOpen={vi.fn()} cardActions merge={{ thread: target, threadLink, service }} />;
    }
    const { rerender } = render(view(original));
    const card = await openCard();
    fireEvent.click(within(card).getByText("Squash merge"));
    rerender(view(renamed));
    await act(async () => { fireEvent.click(within(card).getByText("Squash merge")); });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ threadLink: renamed }));
  });

  it("gives a window without the merge API no service", () => {
    let service: PullRequestMergeService | undefined = {} as PullRequestMergeService;
    return import("../pull-request-merge-context").then(({ usePullRequestMergeService }) => {
      function Probe() {
        service = usePullRequestMergeService();
        return null;
      }
      render(
        <PullRequestMergeProvider desktopApi={undefined} showNotice={vi.fn()}>
          <Probe />
        </PullRequestMergeProvider>,
      );
      expect(service).toBeUndefined();
    });
  });
});
