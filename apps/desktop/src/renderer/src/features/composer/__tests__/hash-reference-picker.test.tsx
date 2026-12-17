import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { resetHashReferencePreferencesForTests } from "../../../lib/hash-reference-preferences";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import {
  EnvironmentSelectionStoreContext,
  createEnvironmentSelectionStore,
} from "../../thread-detail/context-panels/environment-selection-store";
import { Composer } from "../Composer";
import { resetComposerMentionSourcesCache } from "../useComposerMentionSources";

async function flushReactUpdates(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

function makePr(number: number, repo = "PwrAgent"): PrSummary {
  return {
    provider: "github.com",
    org: "pwrdrvr",
    repo,
    number,
    state: "passing",
    title: `PR ${number} summary`,
    url: `https://github.com/pwrdrvr/${repo}/pull/${number}`,
  };
}

function makeThread(
  id: string,
  title: string,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    title,
    titleSource: "explicit",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    ...overrides,
  } as NavigationThreadSummary;
}

describe("Composer numeric # reference order toggle", () => {
  beforeEach(() => {
    resetHashReferencePreferencesForTests();
    resetComposerMentionSourcesCache();
  });

  afterEach(async () => {
    await flushReactUpdates();
    cleanup();
    resetHashReferencePreferencesForTests();
  });

  function renderComposer(
    props: Parameters<typeof Composer>[0],
  ) {
    const store = createEnvironmentSelectionStore();
    return render(
      <EnvironmentSelectionStoreContext.Provider value={store}>
        <Composer {...props} />
      </EnvironmentSelectionStoreContext.Provider>,
    );
  }

  it.each([
    ["studio", /Federation file transfer/],
    ["lab", /Transfer integration tests/],
  ] as const)("links a matching thread on %s from a remote viewer", async (instanceId, label) => {
    const target = { scope: "remote", instanceId: "mini" } as const;
    Object.assign(window, { __pwragentFederationTarget: target });
    try {
      const local = makeThread("local-transfer", "Federation file transfer", { prs: [makePr(5570)] });
      const current = makeThread("active", "Remote active", {
        federation: {
          ref: { backend: "codex", threadId: "active", target },
          instanceLabel: "Mini",
        },
      });
      const peer = makeThread(local.id, "Transfer integration tests", {
        prs: [makePr(5570)],
        federation: {
          ref: buildFederatedThreadRef({ backend: "codex", instanceId: "lab", threadId: local.id }),
          instanceLabel: "Lab",
        },
      });
      const jumpSearchRemoteThreads = vi.fn(async () => ({ results: [peer] }));
      const startTurn = vi.fn(async () => { throw new Error("Stop after recording the request"); });
      renderComposer({
        desktopApi: {
          onAgentEvent: () => () => undefined,
          readFederationHealth: async () => ({ health: {
            enabled: true, role: "gateway", status: "connected", instanceId: "studio", localLabel: "Studio", peers: [],
          } }),
          getNavigationQueryPage: async (request) => navigationQueryFixture(request, {
            threads: request.federationTarget?.scope === "local" ? [local] : [current],
          }),
          jumpSearchRemoteThreads,
          startTurn,
        },
        skills: [],
        thread: current,
        threads: [current],
      });
      await flushReactUpdates();
      const textbox = screen.getByRole("textbox", { name: "Reply" });
      fireEvent.change(textbox, { target: { value: "See #5570" } });
      await screen.findByRole("option", { name: /Federation file transfer/ });
      await screen.findByRole("option", { name: /Transfer integration tests/ });
      const option = screen.getByRole("option", { name: label });
      fireEvent.click(option);
      await flushReactUpdates();
      fireEvent.keyDown(textbox, { key: "Enter", code: "Enter" });
      await flushReactUpdates();
      expect(jumpSearchRemoteThreads).toHaveBeenCalledTimes(1);
      expect(jumpSearchRemoteThreads).toHaveBeenCalledWith(expect.objectContaining({
        query: "5570", mentions: { primaryInstanceId: "mini" },
      }), expect.any(Function));
      expect(startTurn).toHaveBeenCalledWith(expect.objectContaining({
        federationTarget: target,
        input: expect.arrayContaining([expect.objectContaining({
          text: expect.stringContaining(`pwragent://thread/local-transfer?backend=codex&instanceId=${instanceId}`),
        })]),
      }));
    } finally {
      Reflect.deleteProperty(window, "__pwragentFederationTarget");
    }
  });

  it("hides the numeric order toggle when no PRs/MRs have ever been seen", async () => {
    const current = makeThread("current", "Current");
    const other = makeThread("other", "Fix #12345");
    const threads = [current, other];
    const desktopApi = {
      onAgentEvent: () => () => undefined,
      getNavigationQueryPage: async (request: Parameters<typeof navigationQueryFixture>[0]) =>
        navigationQueryFixture(request, { threads }),
    };
    renderComposer({
      desktopApi,
      skills: [],
      thread: current,
      threads,
    });
    await flushReactUpdates();

    const textbox = screen.getByRole("textbox", { name: "Reply" });
    await act(async () => {
      fireEvent.change(textbox, { target: { value: "See #12345" } });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole("listbox", { name: "Threads and pull requests" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Numeric # reference order" })).toBeNull();
  });

  it("defaults to PRs/MRs first, flips stickily to Threads first without losing focus, and avoids CLS across text changes", async () => {
    const pr12345 = makePr(12345);
    const current = makeThread("current", "Current");
    const prThread = makeThread("pr-thread", "Implement #12345", { prs: [pr12345] });
    const textThread = makeThread("text-thread", "abc release notes");
    const threads = [current, prThread, textThread];
    const desktopApi = {
      onAgentEvent: () => () => undefined,
      getNavigationQueryPage: async (request: Parameters<typeof navigationQueryFixture>[0]) =>
        navigationQueryFixture(request, { threads }),
    };

    const view = renderComposer({
      desktopApi,
      skills: [],
      thread: current,
      threads,
    });
    await flushReactUpdates();

    const textbox = screen.getByRole("textbox", { name: "Reply" });
    // Once PRs have been observed, the toggle renders immediately even for non-numeric #abc (zero CLS).
    await act(async () => {
      fireEvent.change(textbox, { target: { value: "See #abc" } });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole("listbox", { name: "Threads and pull requests" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Numeric # reference order" })).toBeInTheDocument();

    // Typing #12345 defaults to PRs/MRs first.
    await act(async () => {
      fireEvent.change(textbox, { target: { value: "See #12345" } });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    const listbox = screen.getByRole("listbox", { name: "Threads and pull requests" });
    const initialOptions = within(listbox).getAllByRole("option");
    expect(initialOptions[0]).toHaveTextContent("pwrdrvr/PwrAgent#12345");
    expect(initialOptions[0]).toHaveAttribute("aria-selected", "true");

    // Flipping to Threads puts threads first, resets highlight to index 0, and persists stickily.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    });
    const flippedOptions = within(listbox).getAllByRole("option");
    expect(flippedOptions[0]).toHaveTextContent("#Implement #12345");
    expect(flippedOptions[0]).toHaveAttribute("aria-selected", "true");

    // Enter immediately commits the newly-top thread option.
    await act(async () => {
      fireEvent.keyDown(textbox, { key: "Enter" });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    expect(textbox.querySelector('[data-mention-kind="thread"]')).toHaveAttribute(
      "data-skill-path",
      "pwragent://thread/pr-thread?backend=codex",
    );

    // Remounting preserves the sticky Threads-first preference.
    view.unmount();
    renderComposer({
      desktopApi,
      skills: [],
      thread: current,
      threads,
    });
    await flushReactUpdates();
    const secondTextbox = screen.getByRole("textbox", { name: "Reply" });
    await act(async () => {
      fireEvent.change(secondTextbox, { target: { value: "Again #12345" } });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    const secondListbox = screen.getByRole("listbox", { name: "Threads and pull requests" });
    expect(within(secondListbox).getAllByRole("option")[0]).toHaveTextContent("#Implement #12345");
    expect(screen.getByRole("button", { name: "Threads" })).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps numeric # toggle buttons keyboard-focusable and dismisses on Escape", async () => {
    const pr123 = makePr(123);
    const current = makeThread("current", "Current");
    const prThread = makeThread("pr-thread", "Implement #123", { prs: [pr123] });
    const threads = [current, prThread];
    renderComposer({
      desktopApi: {
        onAgentEvent: () => () => undefined,
        getNavigationQueryPage: async (request) => navigationQueryFixture(request, { threads }),
      },
      skills: [],
      thread: current,
      threads,
    });
    await flushReactUpdates();

    const textbox = screen.getByRole("textbox", { name: "Reply" });
    await act(async () => {
      fireEvent.change(textbox, { target: { value: "See #123" } });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    const prsButton = screen.getByRole("button", { name: "PRs/MRs" });
    const threadsButton = screen.getByRole("button", { name: "Threads" });
    expect(prsButton).not.toHaveAttribute("tabindex", "-1");
    expect(threadsButton).not.toHaveAttribute("tabindex", "-1");

    await act(async () => {
      threadsButton.focus();
    });
    expect(threadsButton).toHaveFocus();

    await act(async () => {
      fireEvent.keyDown(threadsButton, { key: "Escape" });
    });
    expect(screen.queryByRole("listbox", { name: "Threads and pull requests" })).toBeNull();
  });

  it("renders at most one Other instances divider when composing in a remote thread with attached PRs", async () => {
    const exactPr = makePr(123, "PwrAgent");
    const subPr = makePr(1234, "PwrAgent");
    const localPr = makePr(123, "PwrSnap");
    const remoteCurrent = makeThread("remote-cur", "Remote active", {
      prs: [exactPr, subPr],
      federation: {
        ref: buildFederatedThreadRef({ backend: "codex", instanceId: "peer-a", threadId: "remote-cur" }),
        instanceLabel: "Studio Mac",
        peerStatus: "connected",
        capabilities: [],
      },
    });
    const localMatch = makeThread("local-match", "Local #123", { prs: [localPr] });
    const peerMatch = makeThread("peer-match", "Peer #123", {
      prs: [makePr(123, "PeerRepo")],
      federation: {
        ref: buildFederatedThreadRef({ backend: "codex", instanceId: "peer-b", threadId: "peer-match" }),
        instanceLabel: "Mini",
        peerStatus: "connected",
        capabilities: [],
      },
    });
    const threads = [localMatch];
    renderComposer({
      desktopApi: {
        onAgentEvent: () => () => undefined,
        getNavigationQueryPage: async (request) => navigationQueryFixture(request, { threads }),
        jumpSearchRemoteThreads: async () => ({ results: [peerMatch] }),
      },
      skills: [],
      thread: remoteCurrent,
      threads,
    });
    await flushReactUpdates();

    const textbox = screen.getByRole("textbox", { name: "Reply" });
    await act(async () => {
      fireEvent.change(textbox, { target: { value: "Check #123" } });
      await new Promise<void>((resolve) => setTimeout(resolve, 260));
    });

    const listbox = screen.getByRole("listbox", { name: "Threads and pull requests" });
    expect(within(listbox).getAllByText("Other instances")).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    });
    expect(within(listbox).getAllByText("Other instances")).toHaveLength(1);
  });
});
