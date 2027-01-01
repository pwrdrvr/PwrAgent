// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  ThreadSearchResponse,
  ThreadSearchResult,
} from "@pwragent/shared/contracts/thread-search";
import {
  basename,
  createThreadSearchPanelState,
  highlightSnippet,
  ThreadSearchPanel,
  useThreadSearchPanelState,
} from "../ThreadSearchPanel";
import { prMatchToSearchResult } from "../thread-match";
import { formatFullTimestamp } from "../../navigation/thread-time";
import type { DesktopApi } from "../../../lib/desktop-api";

// Counts renders: the title bar and every result card call this hook once
// per render.
// It wraps the real hook, so the provider chip still renders.
const providerChipNeeded = vi.hoisted(() => vi.fn());
vi.mock("../../navigation/provider-chip-visibility", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../navigation/provider-chip-visibility")>();
  providerChipNeeded.mockImplementation(actual.useProviderChipNeeded);
  return { ...actual, useProviderChipNeeded: providerChipNeeded };
});

function searchResult(overrides: Partial<ThreadSearchResult> & { threadId: string }): ThreadSearchResult {
  return {
    backend: "codex",
    source: "codex",
    identityKey: `codex:${overrides.threadId}`,
    title: overrides.threadId,
    score: 25,
    confidence: "medium",
    linkedDirectories: [],
    matchReasons: [{ kind: "provider_content_match" }],
    snippets: [],
    ...overrides,
  };
}

function searchResponse(results: ThreadSearchResult[], query = "deploy"): ThreadSearchResponse {
  return {
    backend: "all", contentMode: "available", fetchedAt: 1_000, filters: {}, query, results,
    searchedScopes: ["metadata"], semanticMode: "disabled", unavailableScopes: [],
  };
}

async function runSearch(query = "deploy"): Promise<void> {
  fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: query } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByRole("list");
}

function resultTitles(): string[] {
  return Array.from(document.querySelectorAll(".thread-search-result__title"))
    .map((title) => title.textContent ?? "");
}

describe("ThreadSearchPanel result times", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prints each thread's last activity as the sidebar does, with the full date on hover", async () => {
    const now = Date.UTC(2026, 10, 20, 12);
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const fourteenMinutes = now - 14 * 60_000;
    const created = now - 3 * 24 * 3_600_000;
    const searchThreads = vi.fn(async () => searchResponse([
      searchResult({ threadId: "updated", updatedAt: fourteenMinutes, createdAt: created }),
      searchResult({ threadId: "created-only", createdAt: created }),
      searchResult({ threadId: "undated" }),
    ]));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    await runSearch();

    const times = Array.from(document.querySelectorAll(".thread-search-result__time"));
    expect(times.map((time) => time.textContent)).toEqual(["14m", "3d"]);
    expect(times[0]).toHaveAttribute("data-tooltip", formatFullTimestamp(fourteenMinutes));
    // A result with no time prints none: "now" would be a false claim.
    expect(screen.getByRole("button", { name: /undated/ })
      .querySelector(".thread-search-result__time")).toBeNull();
  });

  it("prefers the sidebar's current time for a thread that moved since the search", async () => {
    const now = Date.UTC(2026, 10, 20, 12);
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const searchThreads = vi.fn(async () => searchResponse([
      searchResult({ threadId: "thread-1", updatedAt: now - 5 * 3_600_000 }),
    ]));
    const threads: NavigationThreadSummary[] = [{
      id: "thread-1", title: "thread-1", titleSource: "explicit", source: "codex", inbox: { inInbox: true },
      linkedDirectories: [], updatedAt: now - 2 * 60_000,
    }];
    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads } as DesktopApi}
        onOpenResult={vi.fn()}
        threads={threads}
      />,
    );
    await runSearch();
    expect(document.querySelector(".thread-search-result__time")).toHaveTextContent("2m");
  });

  it("carries a PR-number match's times from the navigation thread", () => {
    const result = prMatchToSearchResult({
      id: "thread-1", title: "PR thread", titleSource: "explicit", source: "codex", inbox: { inInbox: true },
      linkedDirectories: [], createdAt: 10, updatedAt: 20,
    }, 779);
    expect(result).toMatchObject({ createdAt: 10, updatedAt: 20 });
  });

  it("names the confidence band in the tooltip and in the card's name", async () => {
    const searchThreads = vi.fn(async () => searchResponse([
      searchResult({ threadId: "one", confidence: "high" }),
    ]));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    await runSearch();
    expect(screen.getByText("Message content")).toHaveAttribute("data-tooltip", "High confidence");
    // The tooltip needs a pointer; the name does not.
    expect(screen.getByRole("button", { name: /Message content, high confidence/ }))
      .toBeInTheDocument();
  });

  it("keeps the age label true while the results stay open", async () => {
    const now = Date.UTC(2026, 10, 20, 12);
    vi.useFakeTimers({ now, toFake: ["Date", "setInterval", "clearInterval"] });
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    const searchThreads = vi.fn(async () => searchResponse([
      searchResult({ threadId: "one", updatedAt: now - 14 * 60_000 }),
    ]));
    const view = render(
      <ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />,
    );
    await runSearch();
    providerChipNeeded.mockClear();
    expect(document.querySelector(".thread-search-result__time")).toHaveTextContent("14m");
    act(() => {
      vi.advanceTimersByTime(3 * 60_000);
    });
    expect(document.querySelector(".thread-search-result__time")).toHaveTextContent("17m");
    // Only the label rendered, not the card or the title bar.
    expect(providerChipNeeded).not.toHaveBeenCalled();
    // The label's own timer stops on unmount. jsdom can schedule its own
    // focus-fixup interval, which is unrelated to this subscription.
    const minuteCall = setIntervalSpy.mock.calls.findIndex(([, delay]) => delay === 60_000);
    expect(minuteCall).toBeGreaterThanOrEqual(0);
    const minuteTimer = setIntervalSpy.mock.results[minuteCall]!.value;
    view.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledWith(minuteTimer);
  });
});

describe("ThreadSearchPanel result order", () => {
  it("sorts by latest activity on request and returns to the search's ranking", async () => {
    const searchThreads = vi.fn(async () => searchResponse([
      searchResult({ threadId: "old", updatedAt: 100 }),
      searchResult({ threadId: "newest", updatedAt: 300 }),
      searchResult({ threadId: "middle", updatedAt: 200 }),
    ]));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    await runSearch();
    const sort = screen.getByRole("group", { name: "Sort results" });
    expect(resultTitles()).toEqual(["old", "newest", "middle"]);
    expect(screen.getByRole("button", { name: "Best match" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "Latest" }));
    expect(resultTitles()).toEqual(["newest", "middle", "old"]);
    expect(screen.getByRole("button", { name: "Latest" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "Best match" }));
    expect(resultTitles()).toEqual(["old", "newest", "middle"]);
    expect(sort).toBeInTheDocument();
  });

  it("offers no sort for a single result", async () => {
    const searchThreads = vi.fn(async () => searchResponse([searchResult({ threadId: "only" })]));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    await runSearch();
    expect(screen.queryByRole("group", { name: "Sort results" })).toBeNull();
  });
});

describe("ThreadSearchPanel remote summary", () => {
  it("counts the instances with no match and lists every instance in the tooltip", async () => {
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      ...searchResponse([searchResult({ threadId: "one" })]),
      remoteInstances: [
        { instanceId: "a", instanceLabel: "Mini / default", resultCount: 0 },
        { instanceId: "b", instanceLabel: "Outpost / docker", resultCount: 0 },
        { instanceId: "c", instanceLabel: "Max / default", resultCount: 0 },
      ],
    }));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    await runSearch();
    expect(screen.getByText("Remote: no matches on 3 instances")).toHaveAttribute(
      "data-tooltip",
      "Remote: Mini / default (0), Outpost / docker (0), Max / default (0)",
    );
  });
});

describe("ThreadSearchPanel arrow keys", () => {
  it("walks from the search field through the results and back", async () => {
    const searchThreads = vi.fn(async () => searchResponse([
      searchResult({ threadId: "first" }),
      searchResult({ threadId: "second" }),
    ]));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    await runSearch();
    const input = screen.getByLabelText("Search threads");
    const first = screen.getByRole("button", { name: /first/ });
    const second = screen.getByRole("button", { name: /second/ });
    input.focus();

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(second).toHaveFocus();
    // The last result is the end of the list.
    fireEvent.keyDown(second, { key: "ArrowDown" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "ArrowUp" });
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(input).toHaveFocus();
  });

  it("leaves the arrows to an IME while it is composing", async () => {
    const searchThreads = vi.fn(async () => searchResponse([searchResult({ threadId: "first" })]));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    await runSearch();
    const input = screen.getByLabelText("Search threads");
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowDown", isComposing: true });
    expect(input).toHaveFocus();
  });
});

// Property: typing in the search field renders the field, not the screen
// around it. App owns the lifted search state, so if a keystroke rendered
// the owner it rendered App; and a keystroke that rendered the title bar and
// every result card re-ran each card's snippet highlighting.
describe("ThreadSearchPanel typing cost", () => {
  it("renders neither the state's owner, the title bar nor the result cards on a keystroke", async () => {
    const searchThreads = vi.fn(async () => searchResponse([
      searchResult({ threadId: "first" }),
      searchResult({ threadId: "second" }),
      searchResult({ threadId: "third" }),
    ]));
    let ownerRenders = 0;
    function Owner() {
      ownerRenders += 1;
      const state = useThreadSearchPanelState();
      // App hands the panel new handler functions on every render.
      return (
        <ThreadSearchPanel
          desktopApi={{ searchThreads } as DesktopApi}
          state={state}
          onOpenResult={() => undefined}
          onOpenResultInRemoteViewer={() => undefined}
        />
      );
    }
    render(<Owner />);
    await runSearch();
    const ownerRendersAfterSearch = ownerRenders;
    providerChipNeeded.mockClear();

    const input = screen.getByLabelText("Search threads");
    for (const value of ["deploy ", "deploy p", "deploy pr", "deploy pre"]) {
      fireEvent.change(input, { target: { value } });
    }

    expect(input).toHaveValue("deploy pre");
    expect(ownerRenders).toBe(ownerRendersAfterSearch);
    expect(providerChipNeeded).not.toHaveBeenCalled();
  });

  it("keeps the query and results for a panel that mounts again on the same state", async () => {
    const searchThreads = vi.fn(async () => searchResponse([searchResult({ threadId: "kept" })]));
    function Owner(props: { open: boolean }) {
      const state = useThreadSearchPanelState();
      return props.open ? (
        <ThreadSearchPanel
          desktopApi={{ searchThreads } as DesktopApi}
          state={state}
          onOpenResult={vi.fn()}
        />
      ) : null;
    }
    const view = render(<Owner open />);
    await runSearch();
    view.rerender(<Owner open={false} />);
    view.rerender(<Owner open />);
    expect(screen.getByLabelText("Search threads")).toHaveValue("deploy");
    expect(screen.getByRole("button", { name: /kept/ })).toBeInTheDocument();
  });
});

describe("ThreadSearchPanel", () => {
  it("renders remote content results while another owner is still searching", async () => {
    const pending = Promise.withResolvers<ThreadSearchResponse>();
    let progress: ((response: ThreadSearchResponse) => void) | undefined;
    const searchThreads = vi.fn(async (_request, onProgress) => {
      progress = onProgress;
      return await pending.promise;
    });
    const onOpenResult = vi.fn();
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={onOpenResult} />);
    fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "DKIM" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const response: ThreadSearchResponse = {
      backend: "all", fetchedAt: 1, query: "DKIM", filters: {}, contentMode: "available",
      semanticMode: "disabled", searchedScopes: ["provider_content"], unavailableScopes: [],
      remoteInstances: [{ instanceId: "owner", instanceLabel: "Owner Mac", resultCount: 1 },
        { instanceId: "slow", instanceLabel: "Slow Mac", resultCount: 0, searching: true }],
      results: [{ backend: "acp:grok", source: "acp:grok", threadId: "audit", identityKey: "remote-audit",
        title: "Audit example.com against a tweet", score: 25, confidence: "medium", linkedDirectories: [],
        matchReasons: [{ kind: "provider_content_match" }],
        snippets: [{ scope: "provider_content", text: "Check DKIM and DMARC", turnId: "match-turn" }],
        federation: { instanceLabel: "Owner Mac", ref: { backend: "acp:grok", threadId: "audit",
          target: { scope: "remote", instanceId: "owner" } } } }],
    };
    act(() => progress?.(response));
    expect(screen.getByText("Message content")).toBeInTheDocument();
    expect(screen.getByText(/Slow Mac searching/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Audit example.com/ }));
    expect(onOpenResult).toHaveBeenCalledWith(expect.objectContaining({ backend: "acp:grok", turnId: "match-turn",
      federation: response.results[0].federation }));
    await act(async () => pending.resolve(response));
  });

  it("ignores replaced search results and cancels the current search on unmount", async () => {
    const first = Promise.withResolvers<ThreadSearchResponse>();
    const second = Promise.withResolvers<ThreadSearchResponse>();
    const callbacks: Array<(response: ThreadSearchResponse) => void> = [];
    const searchThreads = vi.fn(async (_request, onProgress) => {
      callbacks.push(onProgress);
      return await (callbacks.length === 1 ? first.promise : second.promise);
    });
    const cancelThreadSearch = vi.fn(async () => {});
    const view = render(<ThreadSearchPanel desktopApi={{ searchThreads, cancelThreadSearch } as DesktopApi} onOpenResult={vi.fn()} />);
    const input = screen.getByLabelText("Search threads");
    fireEvent.change(input, { target: { value: "DKIM" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.change(input, { target: { value: "DMARC" } });
    fireEvent.click(screen.getByRole("button", { name: "Searching" }));
    const stale: ThreadSearchResponse = { backend: "all", fetchedAt: 1, query: "STALE", filters: {},
      contentMode: "available", semanticMode: "disabled", results: [], searchedScopes: [], unavailableScopes: [] };
    act(() => callbacks[0](stale));
    await act(async () => first.resolve(stale));
    expect(screen.queryByText(/STALE/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    view.unmount();
    expect(cancelThreadSearch).toHaveBeenCalledOnce();
    await act(async () => second.resolve(stale));
  });

  it("marks unfinished owners stopped and ignores late progress after Stop", async () => {
    const pending = Promise.withResolvers<ThreadSearchResponse>();
    let progress: ((response: ThreadSearchResponse) => void) | undefined;
    const cancelThreadSearch = vi.fn(async () => {});
    const searchThreads = vi.fn(async (_request, onProgress) => { progress = onProgress; return await pending.promise; });
    render(<ThreadSearchPanel desktopApi={{ searchThreads, cancelThreadSearch } as DesktopApi} onOpenResult={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "DKIM" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const partial: ThreadSearchResponse = { backend: "all", fetchedAt: 1, query: "DKIM", filters: {},
      contentMode: "available", semanticMode: "disabled", results: [], searchedScopes: [], unavailableScopes: [],
      remoteInstances: [{ instanceId: "slow", instanceLabel: "Slow Mac", searching: true, resultCount: 0 }] };
    act(() => progress?.(partial));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(cancelThreadSearch).toHaveBeenCalledOnce();
    expect(screen.getByText(/Slow Mac stopped/)).toBeInTheDocument();
    act(() => progress?.({ ...partial, query: "STALE" }));
    await act(async () => pending.resolve({ ...partial, query: "STALE" }));
    expect(screen.queryByText(/STALE/)).not.toBeInTheDocument();
  });

  it("shows peer failures even when no results match", async () => {
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      backend: "all", fetchedAt: 1, query: "DKIM", filters: {}, contentMode: "available",
      semanticMode: "disabled", results: [], searchedScopes: [],
      unavailableScopes: [{ scope: "provider_content", reason: "error", message: "Old Mac: Update PwrAgent" }],
      remoteInstances: [{ instanceId: "old", instanceLabel: "Old Mac", resultCount: 0, failed: true }],
    }));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "DKIM" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/Old Mac unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/Old Mac: Update PwrAgent/)).toBeInTheDocument();
  });

  describe("search coverage", () => {
    const partial = (label?: string): ThreadSearchResponse["unavailableScopes"][number] => ({
      scope: "provider_content",
      reason: "not_indexed",
      message: `${label ? `${label}: ` : ""}Checked messages in at most 50 threads, so older matches may be missing. Narrow by project or filter to reach them.`,
    });
    const readFailure = (message: string): ThreadSearchResponse["unavailableScopes"][number] => ({
      scope: "provider_content", backend: "codex", reason: "error", message,
    });
    const search = async (
      response: Partial<ThreadSearchResponse>,
      query = "deploy",
    ): Promise<HTMLElement> => {
      const searchThreads = vi.fn(async () => ({ ...searchResponse([], query), ...response }));
      render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
      fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: query } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument());
      await screen.findByText(/^\d+$/, { selector: ".thread-search-results-meta strong" });
      return document.querySelector<HTMLElement>(".thread-search__body")!;
    };

    it("says once that older messages were not checked, however many machines report it", async () => {
      const body = await search({
        results: [searchResult({ threadId: "Ship it" })],
        unavailableScopes: [partial(), partial("Mini"), partial("Laptop"), partial("Linux")],
      });
      const notes = screen.getByRole("group", { name: "Search notes" });
      expect(notes).toHaveTextContent(
        /^Some older messages weren’t checked, so matches may be missing\. Type @ to pick a project and check more of its threads\.$/,
      );
      expect(body).not.toHaveTextContent(/provider.content|not_indexed|Mini|at most 50/);
      expect(screen.getByText(/Some matches may be missing/).closest('[role="status"]')).not.toBeNull();
    });

    it("counts one broken provider's failed threads on one line", async () => {
      await search({
        unavailableScopes: [
          readFailure("Session not found"),
          ...Array.from({ length: 49 }, () => readFailure("Timed out")),
        ],
      });
      const notes = screen.getByRole("group", { name: "Search notes" });
      expect(notes.querySelectorAll("details")).toHaveLength(1);
      expect(notes.querySelector("summary")).toHaveTextContent("Couldn’t read messages in 50 threads.");
      expect(Array.from(notes.querySelectorAll("li"), (item) => item.textContent)).toEqual([
        "OpenAI · Timed out (49 threads)",
        "OpenAI · Session not found",
      ]);
    });

    it("lists at most five reasons and counts the rest", async () => {
      await search({
        unavailableScopes: Array.from({ length: 7 }, (_, index) => readFailure(`Reason ${index}`)),
      });
      const items = screen.getByRole("group", { name: "Search notes" }).querySelectorAll("li");
      expect(items).toHaveLength(6);
      expect(items[5]).toHaveTextContent("and 2 more reasons");
    });

    it("names every machine that could not be searched", async () => {
      await search({
        unavailableScopes: Array.from({ length: 7 }, (_, index) => ({
          scope: "provider_content" as const, reason: "error" as const, message: `Machine ${index}: Offline`,
        })),
      });
      const notes = screen.getByRole("group", { name: "Search notes" });
      expect(notes.querySelector("summary")).toHaveTextContent("Couldn’t search 7 machines.");
      expect(Array.from(notes.querySelectorAll("li"), (item) => item.textContent))
        .toEqual(Array.from({ length: 7 }, (_, index) => `Machine ${index}: Offline`));
    });

    it.each([
      ["everything was read", [], "No threads match that search"],
      ["older messages were not read", [partial()], "No matches found"],
      ["a thread could not be read", [readFailure("Timed out")], "No matches found"],
    ] as const)("claims no thread matches only for a full search: %s", async (_case, scopes, title) => {
      const body = await search({ unavailableScopes: [...scopes] }, '"ship it"');
      expect(screen.getByText(title)).toBeInTheDocument();
      // The advice is to narrow or reword, and the query is not quoted twice.
      expect(body).not.toHaveTextContent(/broader|ship it/);
    });

    it("drops the project advice when the searched query names one, even after an edit", async () => {
      await search({ unavailableScopes: [partial()] }, "deploy @PwrAgent");
      fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "deploy" } });
      expect(screen.getByText(/Some older messages weren’t checked/)).not.toHaveTextContent("pick a project");
    });

    it("holds the older-messages line until the search ends, and shows failures at once", async () => {
      const pending = Promise.withResolvers<ThreadSearchResponse>();
      let progress: ((response: ThreadSearchResponse) => void) | undefined;
      const searchThreads = vi.fn(async (_request: unknown, report?: typeof progress) => {
        progress = report;
        return await pending.promise;
      });
      render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
      fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "deploy" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      const response: ThreadSearchResponse = {
        ...searchResponse([searchResult({ threadId: "Ship it" })]),
        unavailableScopes: [
          { scope: "provider_content", reason: "error", message: "Old Mac: Offline" },
          partial(),
        ],
      };
      act(() => progress?.(response));
      const notes = screen.getByRole("group", { name: "Search notes" });
      expect(notes).toHaveTextContent("Couldn’t search one machine. Old Mac: Offline");
      expect(notes).not.toHaveTextContent("older messages");
      expect(screen.queryByText(/Some matches may be missing/)).not.toBeInTheDocument();
      // A late line must not move a card, so the notes follow the results.
      expect(screen.getByRole("list").compareDocumentPosition(notes))
        .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      await act(async () => pending.resolve(response));
      expect(notes).toHaveTextContent("Some older messages weren’t checked");
    });

    it("does not claim a full search on returning to one that failed", async () => {
      const searchThreads = vi.fn(async (
        _request: unknown, report?: (response: ThreadSearchResponse) => void,
      ): Promise<ThreadSearchResponse> => {
        report?.(searchResponse([]));
        throw new Error("Search index unavailable");
      });
      const panel = (
        <ThreadSearchPanel
          desktopApi={{ searchThreads } as DesktopApi}
          state={createThreadSearchPanelState()}
          onOpenResult={vi.fn()}
        />
      );
      const { unmount } = render(panel);
      fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "deploy" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await screen.findByText("Search index unavailable");
      unmount();
      render(panel);
      expect(screen.getByText("Search stopped")).toBeInTheDocument();
      expect(screen.queryByText(/No threads match/)).not.toBeInTheDocument();
    });

    it.each(["Stop", "leaving the screen"])(
      "does not claim a full search after %s, and keeps focus in the screen",
      async (ending) => {
        const searchThreads = vi.fn(async (
          _request: unknown, report?: (response: ThreadSearchResponse) => void,
        ) => {
          report?.({
            ...searchResponse([]),
            remoteInstances: [{ instanceId: "mini", instanceLabel: "Mini", resultCount: 0, searching: true }],
          });
          return await new Promise<ThreadSearchResponse>(() => undefined);
        });
        const state = createThreadSearchPanelState();
        const panel = (
          <ThreadSearchPanel
            desktopApi={{ searchThreads } as DesktopApi}
            state={state}
            onOpenResult={vi.fn()}
          />
        );
        const { unmount } = render(panel);
        // The caret stays in the mention: focus on the field would open the picker.
        fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "deploy @PwrAgent" } });
        fireEvent.click(screen.getByRole("button", { name: /^Search$/ }));
        const stop = await screen.findByRole("button", { name: "Stop" });
        if (ending === "Stop") {
          act(() => stop.focus());
          fireEvent.click(stop);
          expect(screen.queryByRole("listbox", { name: "Projects" })).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: "Search" })).toHaveFocus();
        } else {
          unmount();
          render(panel);
        }
        expect(screen.getByText("Search stopped")).toBeInTheDocument();
        expect(screen.queryByText(/No threads match|Results received so far/)).not.toBeInTheDocument();
      },
    );
  });

  it("toggles accessible search syntax help", () => {
    render(<ThreadSearchPanel onOpenResult={vi.fn()} />);
    const help = screen.getByRole("button", { name: "Search help" });
    expect(help).toHaveAttribute("aria-expanded", "false");
    expect(help).toHaveClass("button--ghost");
    fireEvent.click(help);
    expect(help).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "Search syntax" })).toHaveTextContent("build in:@disk");
    fireEvent.click(help);
    expect(screen.queryByRole("region", { name: "Search syntax" })).not.toBeInTheDocument();
  });

  it("scopes client-side PR matches using the text remaining after mentions", async () => {
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      backend: "all", contentMode: "available", fetchedAt: 1000, filters: {},
      query: "#779 @disk", results: [], searchedScopes: [], semanticMode: "disabled",
      unavailableScopes: [],
    }));
    const threads: NavigationThreadSummary[] = ["DiskHound", "Other"].map((projectKey) => ({
      id: projectKey, title: `${projectKey} thread`, titleSource: "explicit", source: "codex",
      projectKey, linkedDirectories: [], inbox: { inInbox: true },
      prs: [{ provider: "github.com", number: 779, org: "example", repo: projectKey,
        state: "pending", url: `https://github.com/example/${projectKey}/pull/779` }],
    }));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi}
      threads={threads} onOpenResult={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "#779 @disk" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("DiskHound thread")).toBeInTheDocument();
    expect(screen.queryByText("Other thread")).not.toBeInTheDocument();
    expect(searchThreads).toHaveBeenCalledWith(expect.objectContaining({ query: "#779 @disk" }), expect.any(Function));
  });

  it("defaults global search to active threads and opens a result", async () => {
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      backend: "all",
      contentMode: "available",
      fetchedAt: 1_000,
      filters: { backend: "all", includeArchived: false },
      query: "branch drift",
      results: [
        {
          backend: "codex",
          confidence: "medium",
          identityKey: "codex:thread-1",
          linkedDirectories: [],
          matchReasons: [{ kind: "provider_content_match" }],
          score: 25,
          snippets: [
            {
              scope: "provider_content",
              text: "Asked about branch drift screenshots.",
            },
          ],
          source: "codex",
          threadId: "thread-1",
          title: "Screenshots",
        },
      ],
      searchedScopes: ["metadata", "projection"],
      semanticMode: "disabled",
      unavailableScopes: [],
    }));
    const onOpenResult = vi.fn();

    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads } as DesktopApi}
        onOpenResult={onOpenResult}
      />,
    );

    fireEvent.change(screen.getByLabelText("Search threads"), {
      target: { value: "branch drift" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByText("Screenshots")).toBeInTheDocument();
    expect(searchThreads).toHaveBeenCalledWith({
      contentMode: "available", filters: { includeArchived: false }, limit: 25, query: "branch drift",
    }, expect.any(Function));
    fireEvent.click(screen.getByRole("button", { name: /Screenshots/ }));

    await waitFor(() => {
      expect(onOpenResult).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
      });
    });
  });

  it("closes on Escape, including after typing a query", () => {
    const onClose = vi.fn();
    render(<ThreadSearchPanel onOpenResult={vi.fn()} onClose={onClose} />);

    const input = screen.getByLabelText("Search threads");
    fireEvent.change(input, { target: { value: "still typing" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("finds and marks Agent threads from navigation metadata", async () => {
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      backend: "all",
      contentMode: "available",
      fetchedAt: 1_000,
      filters: {},
      query: "Agent",
      results: [],
      searchedScopes: ["metadata"],
      semanticMode: "disabled",
      unavailableScopes: [],
    }));
    const threads: NavigationThreadSummary[] = [
      {
        id: "agent-1",
        title: "You are Jeeves",
        titleSource: "explicit",
        source: "codex",
        inbox: { inInbox: true },
        linkedDirectories: [],
        agent: {
          name: "Jeeves",
          instructions: "Help people decide what to do next.",
          instructionLineCount: 1,
          instructionsTooLong: false,
          updatedAt: 1_000,
        },
      },
    ];

    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads } as DesktopApi}
        onOpenResult={vi.fn()}
        threads={threads}
      />,
    );

    fireEvent.change(screen.getByLabelText("Search threads"), {
      target: { value: "Agent" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByText("You are Jeeves")).toBeInTheDocument();
    expect(screen.getByLabelText("Agent thread")).toHaveTextContent("Agent");
    expect(screen.getByText("Agent match")).toBeInTheDocument();
  });

  it("labels remote search results and preserves their federation target", async () => {
    const onOpenResult = vi.fn();
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      backend: "all",
      contentMode: "available",
      fetchedAt: 1_000,
      filters: { backend: "all", includeArchived: false },
      query: "deploy",
      results: [
        {
          backend: "codex",
          confidence: "medium",
          identityKey: "remote:client_one:codex:thread-1",
          linkedDirectories: [],
          matchReasons: [{ kind: "title_token_overlap" }],
          score: 10,
          snippets: [{ scope: "metadata", text: "Deploy release" }],
          source: "codex",
          threadId: "thread-1",
          title: "Deploy release",
          federation: {
            ref: {
              backend: "codex",
              target: { scope: "remote", instanceId: "client_one" },
              threadId: "thread-1",
            },
            instanceLabel: "Studio Mac",
            peerStatus: "connected",
          },
        },
      ],
      searchedScopes: ["metadata"],
      semanticMode: "disabled",
      unavailableScopes: [],
    }));

    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads } as DesktopApi}
        onOpenResult={onOpenResult}
      />,
    );
    fireEvent.change(screen.getByLabelText("Search threads"), {
      target: { value: "deploy" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByText("Studio Mac")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Deploy release/ }));

    expect(onOpenResult).toHaveBeenCalledWith({
      backend: "codex",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "client_one" },
          threadId: "thread-1",
        },
        instanceLabel: "Studio Mac",
        peerStatus: "connected",
      },
      threadId: "thread-1",
    });
  });

  it("offers the remote viewer as its own button on remote results only", async () => {
    const remote = {
      ref: {
        backend: "codex" as const,
        target: { scope: "remote" as const, instanceId: "client_one" },
        threadId: "thread-1",
      },
      instanceLabel: "Studio Mac",
      peerStatus: "connected" as const,
    };
    const result = (threadId: string, title: string) => ({
      backend: "codex" as const,
      confidence: "medium" as const,
      identityKey: `codex:${threadId}`,
      linkedDirectories: [],
      matchReasons: [{ kind: "title_token_overlap" as const }],
      score: 10,
      snippets: [],
      source: "codex" as const,
      threadId,
      title,
    });
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      backend: "all",
      contentMode: "available",
      fetchedAt: 1_000,
      filters: { backend: "all", includeArchived: false },
      query: "deploy",
      results: [
        { ...result("thread-1", "Deploy release"), identityKey: "remote:client_one:codex:thread-1",
          federation: remote },
        result("thread-2", "Deploy preview"),
      ],
      searchedScopes: ["metadata"],
      semanticMode: "disabled",
      unavailableScopes: [],
    }));
    const onOpenResult = vi.fn();
    const onOpenResultInRemoteViewer = vi.fn();
    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads } as DesktopApi}
        onOpenResult={onOpenResult}
        onOpenResultInRemoteViewer={onOpenResultInRemoteViewer}
      />,
    );
    fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "deploy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("Studio Mac");

    // One button for the one remote result. Its name keeps the visible label
    // and names the machine; the tooltip says which window opens.
    const popouts = screen.getAllByRole("button", { name: /^Remote viewer/ });
    expect(popouts.map((button) => button.getAttribute("aria-label")))
      .toEqual(["Remote viewer for Studio Mac"]);
    expect(popouts[0]).toHaveTextContent("Remote viewer");
    expect(popouts[0]).toHaveAttribute("data-tooltip", "Open in the Studio Mac window");
    // Its hidden copy in the card does not join the card's name.
    expect(screen.getByRole("button", { name: /Deploy release/ }))
      .not.toHaveAccessibleName(/Remote viewer/);

    fireEvent.click(popouts[0]);
    expect(onOpenResultInRemoteViewer).toHaveBeenCalledExactlyOnceWith(remote);
    expect(onOpenResult).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Deploy release/ }));
    expect(onOpenResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      federation: remote,
      threadId: "thread-1",
    }));
    expect(onOpenResultInRemoteViewer).toHaveBeenCalledTimes(1);
  });

  it("shows no remote viewer button where the window supplies no handler", async () => {
    const searchThreads = vi.fn(async (): Promise<ThreadSearchResponse> => ({
      backend: "all",
      contentMode: "available",
      fetchedAt: 1_000,
      filters: { backend: "all", includeArchived: false },
      query: "deploy",
      results: [{
        backend: "codex",
        confidence: "medium",
        identityKey: "remote:client_one:codex:thread-1",
        linkedDirectories: [],
        matchReasons: [{ kind: "title_token_overlap" }],
        score: 10,
        snippets: [],
        source: "codex",
        threadId: "thread-1",
        title: "Deploy release",
        federation: {
          ref: {
            backend: "codex",
            target: { scope: "remote", instanceId: "client_one" },
            threadId: "thread-1",
          },
          instanceLabel: "Studio Mac",
        },
      }],
      searchedScopes: ["metadata"],
      semanticMode: "disabled",
      unavailableScopes: [],
    }));
    render(<ThreadSearchPanel desktopApi={{ searchThreads } as DesktopApi} onOpenResult={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Search threads"), { target: { value: "deploy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("Studio Mac");
    expect(screen.queryByRole("button", { name: /^Remote viewer/ })).not.toBeInTheDocument();
    expect(document.querySelector(".thread-search-result__popout")).toBeNull();
  });
});

describe("basename", () => {
  it("returns the final segment of a posix path", () => {
    expect(basename("/Users/me/code/PwrAgnt")).toBe("PwrAgnt");
  });

  it("returns the final segment of a windows path", () => {
    expect(basename("C:\\Users\\me\\PwrAgnt")).toBe("PwrAgnt");
  });

  it("ignores a trailing slash", () => {
    expect(basename("/a/b/")).toBe("b");
  });

  it("returns a bare name unchanged", () => {
    expect(basename("PwrAgnt")).toBe("PwrAgnt");
  });
});

describe("highlightSnippet", () => {
  it("highlights whole quoted phrases with or without quotes in the snippet", () => {
    const text = 'An Ad Hoc task, an "ad hoc" fix, and ad with hoc later';
    const { container } = render(<>{highlightSnippet(text, '"ad hoc"')}</>);
    expect(Array.from(container.querySelectorAll("mark"), (mark) => mark.textContent))
      .toEqual(["Ad Hoc", "ad hoc"]);
    expect(container.textContent).toBe(text);
  });

  it("highlights a quoted literal mention and unquoted terms together", () => {
    const { container } = render(<>{highlightSnippet("Fix @disk handling", 'fix "@disk"')}</>);
    expect(Array.from(container.querySelectorAll("mark"), (mark) => mark.textContent))
      .toEqual(["Fix", "@disk"]);
  });

  it("wraps each query token occurrence in a <mark>, case-insensitively", () => {
    const { container } = render(<>{highlightSnippet("the Bar and a bar", "bar")}</>);
    const marks = container.querySelectorAll("mark");
    expect(marks).toHaveLength(2);
    expect(marks[0]).toHaveTextContent("Bar");
    expect(marks[1]).toHaveTextContent("bar");
    // The full text is preserved, just segmented.
    expect(container.textContent).toBe("the Bar and a bar");
  });

  it("treats regex-special characters in the query as literals", () => {
    const { container } = render(<>{highlightSnippet("use a+b not axb", "a+b")}</>);
    const marks = container.querySelectorAll("mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent("a+b");
  });

  it("renders no marks and preserves text when nothing matches", () => {
    const { container } = render(<>{highlightSnippet("hello world", "zzz")}</>);
    expect(container.querySelectorAll("mark")).toHaveLength(0);
    expect(container.textContent).toBe("hello world");
  });

  it("ignores query tokens shorter than two characters", () => {
    const { container } = render(<>{highlightSnippet("a apple", "a")}</>);
    expect(container.querySelectorAll("mark")).toHaveLength(0);
  });
});

// Property: a search asked for from outside the panel (⌘K's "search all")
// runs exactly once to a response, whether the panel is closed, open, or
// mounted twice by StrictMode, and never again on a later mount.
describe("ThreadSearchPanel requested search", () => {
  function setup() {
    const searchThreads = vi.fn(async (request: { query?: string }) =>
      searchResponse([searchResult({ threadId: `hit for ${request.query}` })], request.query));
    const cancelThreadSearch = vi.fn(async () => {});
    return { searchThreads, desktopApi: { searchThreads, cancelThreadSearch } as unknown as DesktopApi };
  }

  it("runs the requested query when the panel mounts, and not again on the next mount", async () => {
    const { searchThreads, desktopApi } = setup();
    const state = createThreadSearchPanelState();
    state.requestSearch("4c1e9ab");
    const view = render(<ThreadSearchPanel desktopApi={desktopApi} state={state} onOpenResult={vi.fn()} />);
    expect(screen.getByLabelText("Search threads")).toHaveValue("4c1e9ab");
    expect(await screen.findByRole("button", { name: /hit for 4c1e9ab/ })).toBeInTheDocument();
    expect(searchThreads).toHaveBeenCalledTimes(1);
    expect(searchThreads).toHaveBeenCalledWith(
      expect.objectContaining({ query: "4c1e9ab" }), expect.any(Function));

    view.unmount();
    render(<ThreadSearchPanel desktopApi={desktopApi} state={state} onOpenResult={vi.fn()} />);
    expect(screen.getByRole("button", { name: /hit for 4c1e9ab/ })).toBeInTheDocument();
    expect(searchThreads).toHaveBeenCalledTimes(1);
  });

  it("opens on the new search, never on the last one's results", async () => {
    const pending = Promise.withResolvers<ThreadSearchResponse>();
    const searchThreads = vi.fn(async () => await pending.promise);
    const state = createThreadSearchPanelState();
    state.setQuery("alpha");
    state.setResponse(searchResponse([searchResult({ threadId: "alpha hit" })], "alpha"));
    state.requestSearch("beta");
    expect(state.getSnapshot().response).toBeUndefined();
    const { container } = render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads } as unknown as DesktopApi}
        state={state}
        onOpenResult={vi.fn()}
      />,
    );
    expect(container.querySelector(".thread-search-result")).toBeNull();
    expect(screen.getByText("Searching threads…")).toBeInTheDocument();
    await act(async () => pending.resolve(searchResponse([], "beta")));
  });

  it("runs each request made while the panel is open", async () => {
    const { searchThreads, desktopApi } = setup();
    const state = createThreadSearchPanelState();
    render(<ThreadSearchPanel desktopApi={desktopApi} state={state} onOpenResult={vi.fn()} />);
    act(() => state.requestSearch("first"));
    expect(await screen.findByRole("button", { name: /hit for first/ })).toBeInTheDocument();
    act(() => state.requestSearch("second"));
    expect(await screen.findByRole("button", { name: /hit for second/ })).toBeInTheDocument();
    expect(searchThreads.mock.calls.map(([request]) => request.query)).toEqual(["first", "second"]);
  });

  it("still reaches a response when StrictMode mounts the panel twice", async () => {
    const { desktopApi } = setup();
    const state = createThreadSearchPanelState();
    state.requestSearch("4c1e9ab");
    render(
      <StrictMode>
        <ThreadSearchPanel desktopApi={desktopApi} state={state} onOpenResult={vi.fn()} />
      </StrictMode>,
    );
    expect(await screen.findByRole("button", { name: /hit for 4c1e9ab/ })).toBeInTheDocument();
    expect(state.getSnapshot().searchRequest).toBeUndefined();
  });

  it("drops a request the operator stops", async () => {
    const pending = Promise.withResolvers<ThreadSearchResponse>();
    const searchThreads = vi.fn(async () => await pending.promise);
    const state = createThreadSearchPanelState();
    state.requestSearch("slow");
    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads, cancelThreadSearch: vi.fn(async () => {}) } as unknown as DesktopApi}
        state={state}
        onOpenResult={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(state.getSnapshot().searchRequest).toBeUndefined();
    await act(async () => pending.resolve(searchResponse([])));
  });

  it("preserves -on: machine exclusions when toggling machine filter chips", async () => {
    const searchThreads = vi.fn(async () => searchResponse([]));
    const state = createThreadSearchPanelState();
    state.setQuery("-on:docker fix");
    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads, cancelThreadSearch: vi.fn(async () => {}) } as unknown as DesktopApi}
        state={state}
        machineOptions={[
          { instanceId: "local-m5", label: "M5 Max", shortLabel: "M5 Max", isLocal: true },
          { instanceId: "pwr_m2", label: "M2 Max", shortLabel: "M2 Max" },
          { instanceId: "pwr_docker", label: "Linux / docker", shortLabel: "docker" },
        ]}
        onOpenResult={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "M2 Max" }));
    });
    const nextQuery = state.getSnapshot().query;
    expect(nextQuery).toContain("on:m2max");
    expect(nextQuery).toContain("-on:docker");
  });

  it("applies has: and on: filters when merging client-side PR number matches", async () => {
    const searchThreads = vi.fn(async () => searchResponse([]));
    const state = createThreadSearchPanelState();
    state.requestSearch("#42 has:unpushed");
    render(
      <ThreadSearchPanel
        desktopApi={{ searchThreads, cancelThreadSearch: vi.fn(async () => {}) } as unknown as DesktopApi}
        state={state}
        threads={[
          {
            id: "clean-pr",
            source: "codex",
            title: "Clean PR thread",
            titleSource: "explicit",
            linkedDirectories: [],
            inbox: { inInbox: false },
            gitWorkingState: {
              dirtyFiles: 0,
              untrackedFiles: 0,
              unpushedCommits: 0,
              dirtyAdditions: 0,
              dirtyDeletions: 0,
            },
            prs: [{
              provider: "github.com",
              org: "pwrdrvr",
              repo: "PwrAgnt",
              number: 42,
              url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
              state: "passing",
            }],
          },
        ]}
        onOpenResult={vi.fn()}
      />,
    );
    await waitFor(() => expect(searchThreads).toHaveBeenCalled());
    expect(screen.queryByText("Clean PR thread")).toBeNull();
  });
});
