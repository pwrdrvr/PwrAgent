import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  ReadThreadCommitPushPlanResponse,
} from "@pwragent/shared/contracts/thread-git-actions";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationDirectoryView } from "../../../../lib/navigation-loaded-rows";
import { DetailsFoldersSection } from "../DetailsFoldersSection";

afterEach(cleanup);

const checkout = {
  id: "/fixture/worktrees/topic", kind: "worktree" as const, label: "Project",
  path: "/fixture/Project", worktreePath: "/fixture/worktrees/topic",
};
const clean = {
  dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0,
};
const thread: NavigationThreadSummary = {
  id: "t1", title: "Thread", titleSource: "explicit", source: "codex",
  projectKey: checkout.worktreePath, linkedDirectories: [checkout], gitBranch: "topic/x",
  gitWorkingState: clean, inbox: { inInbox: false },
};
const tracked = [{
  key: "project", label: "Project", path: "/fixture/Project",
  gitStatus: {
    currentBranch: "main",
    defaultBranch: "main",
    branchDetails: [
      { name: "main", inUse: true, lastCommitAt: 3 },
      { name: "topic/x", inUse: true, lastCommitAt: 2 },
      { name: "topic/y", lastCommitAt: 1 },
    ],
    baseBranches: ["origin/main"],
  },
}] as unknown as NavigationDirectoryView[];

function section(props: Partial<Parameters<typeof DetailsFoldersSection>[0]> = {}) {
  return <DetailsFoldersSection
    thread={thread} trackedDirectories={tracked}
    hideTooltip={() => undefined} showTooltip={() => undefined}
    {...props}
  />;
}

function openBranchPicker(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Branch: topic/x" }));
  return screen.getByRole("listbox", { name: "Branch options" });
}

describe("Details › Folders & git branch row", () => {
  it("lists the repository's local branches and switches the thread's checkout", async () => {
    const switchThreadBranch = vi.fn(async () => ({ ok: true as const, branch: "topic/y", switched: true }));
    const refreshThreadGitWorkingState = vi.fn(async () => ({ scheduled: true }));
    const onRefreshNavigation = vi.fn(async () => undefined);
    render(section({ desktopApi: { switchThreadBranch, refreshThreadGitWorkingState }, onRefreshNavigation }));

    const list = openBranchPicker();
    // Local branches only: a remote-tracking base is not something to switch to.
    expect(within(list).getAllByRole("option").map((option) => option.getAttribute("aria-label")))
      .toEqual(["topic/x", "main", "topic/y"]);
    expect(within(list).queryByRole("option", { name: "origin/main" })).toBeNull();
    // The menu is portaled out of the rail, which clips.
    expect(list.closest(".branch-picker__menu--portal")?.parentElement).toBe(document.body);

    fireEvent.click(within(list).getByRole("option", { name: "topic/y" }));
    await waitFor(() => expect(onRefreshNavigation).toHaveBeenCalledOnce());
    expect(switchThreadBranch).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "t1", branch: "topic/y" });
    expect(refreshThreadGitWorkingState).toHaveBeenCalledWith(expect.objectContaining({ threadId: "t1", trigger: "user" }));
  });

  it("shows the owner's refusal and leaves the branch as it was", async () => {
    const message = "This checkout has uncommitted changes. Commit, stash or discard them, then switch.";
    const switchThreadBranch = vi.fn(async () => ({ ok: false as const, reason: "dirty" as const, message }));
    const onRefreshNavigation = vi.fn(async () => undefined);
    render(section({
      desktopApi: { switchThreadBranch },
      onRefreshNavigation,
      thread: { ...thread, gitWorkingState: { ...clean, dirtyFiles: 1 } },
    }));
    const list = openBranchPicker();
    expect(screen.getByText("Commit or stash this checkout's changes before switching")).toBeVisible();
    fireEvent.click(within(list).getByRole("option", { name: "main" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("button", { name: "Branch: topic/x" })).toBeEnabled();
    expect(onRefreshNavigation).not.toHaveBeenCalled();
  });

  it("switches a peer's thread on its owner, from the owner's branches", async () => {
    const switchThreadBranch = vi.fn(async () => ({ ok: true as const, branch: "owner/feature", switched: true }));
    const refreshThreadGitWorkingState = vi.fn(async () => ({ scheduled: true }));
    const onRefreshNavigation = vi.fn(async () => undefined);
    render(section({
      desktopApi: { switchThreadBranch, refreshThreadGitWorkingState },
      onRefreshNavigation,
      thread: peerThread,
      // This machine has a checkout at the same path, with other branches.
      ownerWorkspaceDirectories: [{
        key: checkout.id, label: "Project", path: checkout.path,
        gitStatus: { currentBranch: "main", branchDetails: [{ name: "main", inUse: true }, { name: "owner/feature" }] },
      }],
    }));
    const list = openBranchPicker();
    expect(within(list).getAllByRole("option").map((option) => option.getAttribute("aria-label")))
      .toEqual(["topic/x", "main", "owner/feature"]);
    expect(within(list).queryByRole("option", { name: "topic/y" })).toBeNull();

    fireEvent.click(within(list).getByRole("option", { name: "owner/feature" }));
    await waitFor(() => expect(onRefreshNavigation).toHaveBeenCalledOnce());
    expect(switchThreadBranch).toHaveBeenCalledExactlyOnceWith({
      backend: "claude", threadId: "owner-t1", branch: "owner/feature", federationTarget: peerTarget,
    });
    expect(refreshThreadGitWorkingState).toHaveBeenCalledWith({
      backend: "claude", threadId: "owner-t1", federationTarget: peerTarget, trigger: "user",
    });
  });

  it("scans the tracked projects once, not once per streamed delta", () => {
    // Every delta re-renders the rail with a fresh thread; finding the
    // project whose branches to list scans every tracked project.
    let rowsRead = 0;
    const many = [
      ...Array.from({ length: 49 }, (_, index) => ({ key: `other-${index}`, label: "Other", path: `/fixture/other-${index}` })),
      ...tracked,
    ] as unknown as NavigationDirectoryView[];
    const counted = new Proxy(many, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) rowsRead += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const delta = () => section({
      desktopApi: { switchThreadBranch: vi.fn() },
      trackedDirectories: counted,
      // A delta brings a new thread object; its folders keep their identity.
      thread: { ...thread },
    });
    const view = render(delta());
    for (let index = 0; index < 20; index += 1) view.rerender(delta());
    // One scan to resolve the branches and one for Attach folder's list.
    expect(rowsRead).toBeLessThanOrEqual(2 * many.length);
    expect(screen.getByRole("button", { name: "Branch: topic/x" })).toBeVisible();
  });

  it("keeps a federated thread's branch read-only", () => {
    render(section({
      desktopApi: { switchThreadBranch: vi.fn() },
      thread: { ...thread, federation: { ref: { backend: "codex", threadId: "t1", target: { scope: "remote", instanceId: "peer" } } } } as NavigationThreadSummary,
    }));
    expect(screen.queryByRole("button", { name: "Branch: topic/x" })).toBeNull();
    expect(screen.getByText("topic/x")).toBeVisible();
  });
});

const peerTarget = { scope: "remote" as const, instanceId: "peer" };
const peerThread = {
  ...thread,
  federation: {
    ref: { backend: "claude", threadId: "owner-t1", target: peerTarget },
    instanceLabel: "Peer",
    capabilities: ["thread_git_actions_v1", "turn_control"],
  },
} as NavigationThreadSummary;

const plan = (overrides: Partial<Extract<ReadThreadCommitPushPlanResponse, { ok: true }>> = {}) => ({
  ok: true as const,
  branch: "topic/x",
  defaultBranch: "main",
  upstream: { remote: "origin", branch: "main" },
  remotes: [
    { name: "origin", url: "git@example.invalid:o/r.git", unpushedCommits: 2 },
    { name: "fork", unpushedCommits: 3 },
  ],
  defaultRemote: "origin",
  changedFiles: 2,
  conflictedFiles: 0,
  ...overrides,
});

function commitApi(response = plan(), draft = "feat: draft") {
  return {
    readThreadCommitPushPlan: vi.fn(async () => response),
    draftThreadCommitMessage: vi.fn(async () => ({ ok: true as const, message: draft })),
    commitAndPushThread: vi.fn(async () => ({ ok: true as const, branch: "topic/x", remote: "fork", commit: "abc1234" })),
    refreshThreadGitWorkingState: vi.fn(async () => ({ scheduled: true })),
  };
}

describe("Details › Folders & git Commit & push", () => {
  it("is absent when there is nothing to commit or push", () => {
    render(section({ desktopApi: commitApi() }));
    expect(screen.queryByRole("button", { name: /Commit & push|^Push/ })).toBeNull();
  });

  it("commits the edited draft and pushes to the remote the operator picks", async () => {
    const api = commitApi();
    const onRefreshNavigation = vi.fn(async () => undefined);
    render(section({
      desktopApi: api,
      onRefreshNavigation,
      // The owner's dirtyFiles counts the untracked file too: two files in all.
      thread: { ...thread, gitWorkingState: { ...clean, dirtyFiles: 2, untrackedFiles: 1, unpushedCommits: 2 } },
    }));
    const row = screen.getByRole("button", { name: /Commit & push/ });
    expect(row).toHaveTextContent("2 changed");
    fireEvent.click(row);

    const dialog = await screen.findByRole("dialog", { name: "Commit & push" });
    const message = await within(dialog).findByDisplayValue("feat: draft");
    expect(api.draftThreadCommitMessage).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "t1" });
    fireEvent.change(message, { target: { value: "feat: edited" } });

    fireEvent.click(within(dialog).getByRole("combobox", { name: "Push to" }));
    fireEvent.click(screen.getByRole("option", { name: /fork\/topic\/x/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit & push" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.commitAndPushThread).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", threadId: "t1", message: "feat: edited", remote: "fork",
    });
    expect(screen.getByRole("status")).toHaveTextContent("Committed abc1234 and pushed to fork/topic/x.");
    await waitFor(() => expect(onRefreshNavigation).toHaveBeenCalledOnce());
  });

  it("reads, drafts, commits and pushes a peer's thread on its owner", async () => {
    const api = commitApi();
    render(section({
      desktopApi: api,
      thread: { ...peerThread, gitWorkingState: { ...clean, dirtyFiles: 1 } },
    }));
    fireEvent.click(screen.getByRole("button", { name: /Commit & push/ }));
    const dialog = await screen.findByRole("dialog", { name: "Commit & push" });
    await within(dialog).findByDisplayValue("feat: draft");
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit & push" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const owned = { backend: "claude", threadId: "owner-t1", federationTarget: peerTarget };
    expect(api.readThreadCommitPushPlan).toHaveBeenCalledExactlyOnceWith(owned);
    expect(api.draftThreadCommitMessage).toHaveBeenCalledExactlyOnceWith(owned);
    expect(api.commitAndPushThread).toHaveBeenCalledExactlyOnceWith({ ...owned, message: "feat: draft", remote: "origin" });
  });

  it("reads and drafts a peer's checkout once, however often the rail re-renders", async () => {
    const api = commitApi();
    const props = () => section({
      desktopApi: { ...api },
      thread: { ...peerThread, gitWorkingState: { ...clean, dirtyFiles: 1 } },
    });
    const view = render(props());
    fireEvent.click(screen.getByRole("button", { name: /Commit & push/ }));
    const dialog = await screen.findByRole("dialog", { name: "Commit & push" });
    await within(dialog).findByDisplayValue("feat: draft");
    for (let index = 0; index < 40; index += 1) view.rerender(props());
    await waitFor(() => expect(within(dialog).queryByText("Drafting…")).toBeNull());
    expect(api.readThreadCommitPushPlan).toHaveBeenCalledOnce();
    expect(api.draftThreadCommitMessage).toHaveBeenCalledOnce();
  });

  it("offers no Commit & push on an owner that predates it", () => {
    render(section({
      desktopApi: commitApi(),
      thread: {
        ...peerThread,
        federation: { ...peerThread.federation!, capabilities: ["turn_control"] },
        gitWorkingState: { ...clean, dirtyFiles: 1 },
      },
    }));
    expect(screen.queryByRole("button", { name: /Commit & push/ })).toBeNull();
  });

  it("reads the checkout and drafts once, however often the rail re-renders", async () => {
    const api = commitApi();
    const props = (desktopApi: typeof api) => section({
      desktopApi, thread: { ...thread, gitWorkingState: { ...clean, dirtyFiles: 1 } },
    });
    const view = render(props(api));
    fireEvent.click(screen.getByRole("button", { name: /Commit & push/ }));
    const dialog = await screen.findByRole("dialog", { name: "Commit & push" });
    await within(dialog).findByDisplayValue("feat: draft");
    fireEvent.click(within(dialog).getByRole("combobox", { name: "Push to" }));
    fireEvent.click(screen.getByRole("option", { name: /fork\/topic\/x/ }));
    // A streamed delta re-renders the rail with a fresh desktopApi object.
    for (let index = 0; index < 3; index += 1) view.rerender(props({ ...api }));
    await waitFor(() => expect(within(dialog).queryByText("Drafting…")).toBeNull());
    expect(api.readThreadCommitPushPlan).toHaveBeenCalledOnce();
    expect(api.draftThreadCommitMessage).toHaveBeenCalledOnce();
    expect(within(dialog).getByRole("combobox", { name: "Push to" })).toHaveTextContent("fork/topic/x");
  });

  it("does not replace a message typed before the draft arrives", async () => {
    let resolveDraft: (value: { ok: true; message: string }) => void = () => undefined;
    const api = {
      ...commitApi(),
      draftThreadCommitMessage: vi.fn(() => new Promise<{ ok: true; message: string }>((resolve) => { resolveDraft = resolve; })),
    };
    render(section({ desktopApi: api, thread: { ...thread, gitWorkingState: { ...clean, dirtyFiles: 1 } } }));
    fireEvent.click(screen.getByRole("button", { name: /Commit & push/ }));
    const dialog = await screen.findByRole("dialog", { name: "Commit & push" });
    const message = await within(dialog).findByLabelText("Commit message");
    fireEvent.change(message, { target: { value: "fix: mine" } });
    resolveDraft({ ok: true, message: "feat: late draft" });
    await waitFor(() => expect(within(dialog).queryByText("Drafting…")).toBeNull());
    expect(message).toHaveValue("fix: mine");
  });

  it("offers no commit over unresolved conflicts, and drafts nothing", async () => {
    const api = commitApi(plan({ conflictedFiles: 1 }));
    render(section({ desktopApi: api, thread: { ...thread, gitWorkingState: { ...clean, dirtyFiles: 1 } } }));
    fireEvent.click(screen.getByRole("button", { name: /Commit & push/ }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/1 file on topic\/x has unresolved merge conflicts/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "Commit & push" })).toBeNull();
    expect(within(dialog).queryByLabelText("Commit message")).toBeNull();
    expect(api.draftThreadCommitMessage).not.toHaveBeenCalled();
  });

  it("offers no push without a remote", async () => {
    const api = commitApi(plan({ remotes: [], defaultRemote: undefined, upstream: undefined }));
    render(section({ desktopApi: api, thread: { ...thread, gitWorkingState: { ...clean, dirtyFiles: 1 } } }));
    fireEvent.click(screen.getByRole("button", { name: /Commit & push/ }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/no remote to push to/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "Commit & push" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeVisible();
    expect(api.draftThreadCommitMessage).toHaveBeenCalledTimes(1);
  });

  it("warns before pushing straight to the default branch", async () => {
    const api = commitApi(plan({ branch: "main", changedFiles: 0, upstream: { remote: "origin", branch: "main" } }));
    render(section({
      desktopApi: api,
      thread: { ...thread, gitBranch: "main", gitWorkingState: { ...clean, unpushedCommits: 2 } },
    }));
    fireEvent.click(screen.getByRole("button", { name: /^Push/ }));
    const dialog = await screen.findByRole("dialog", { name: "Push" });
    expect(await within(dialog).findByText(/main is the default branch/)).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Push" })).toBeVisible();
    expect(within(dialog).queryByLabelText("Commit message")).toBeNull();
    expect(api.draftThreadCommitMessage).not.toHaveBeenCalled();
  });
});
