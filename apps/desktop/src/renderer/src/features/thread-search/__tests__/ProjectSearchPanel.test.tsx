// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProjectSearchRequest, ProjectSearchResponse } from "@pwragent/shared/contracts/project-search";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { createThreadSearchPanelState, ThreadSearchPanel } from "../ThreadSearchPanel";

afterEach(cleanup);

const RESPONSE: ProjectSearchResponse = {
  root: "/work/app", query: "drainQueue", truncated: false, tookMs: 5,
  semantic: { status: "used", model: "bge", spaceId: "s", passages: 128, complete: false },
  coverage: { eligibleFiles: 10, scannedFiles: 10, matchingFiles: 1 },
  matches: [{
    path: "src/queue.ts", startLine: 5, endLine: 40, revision: "abc", symbol: { name: "Queue.drainQueue", kind: "method" },
    excerpt: { startLine: 5, endLine: 6, text: "  drainQueue(): void {\n    stop();", truncated: true },
    score: { fused: 0.02, exactSymbol: true, lexical: { rank: 1, score: 9, terms: ["drainqueue"] }, vector: { rank: 3, similarity: 0.71 } },
    alsoIn: [{ path: "src/copy.ts", startLine: 9, endLine: 44 }],
  }],
};

function setup(options: { search?: (request: ProjectSearchRequest) => Promise<ProjectSearchResponse>; thread?: boolean } = {}) {
  const searchProject = vi.fn(options.search ?? (async () => RESPONSE));
  const openApplication = vi.fn(async () => ({ opened: true as const }));
  const api = {
    searchThreads: vi.fn(), searchProject, openApplication, cancelProjectSearch: vi.fn(async () => undefined),
    releaseNavigationQuery: vi.fn(),
    getNavigationQueryPage: vi.fn(async () => ({ directories: [
      { key: "directory:/work/app", kind: "directory", label: "app", path: "/work/app" },
      { key: "directory:/work/site", kind: "directory", label: "site", path: "/work/site" },
    ] })),
  } as unknown as DesktopApi;
  const state = createThreadSearchPanelState();
  const files = {
    thread: options.thread === false ? undefined : { backend: "codex" as const, threadId: "t1", title: "Fix the queue" },
    editorApplication: { id: "vscode" } as never,
  };
  const view = render(<ThreadSearchPanel onOpenResult={vi.fn()} desktopApi={api} state={state} files={files} />);
  return { api, files, openApplication, searchProject, state, user: userEvent.setup(), view };
}

describe("file search", () => {
  it("searches the open thread's folder, explains the match and opens the cited line", async () => {
    const { openApplication, searchProject, user } = setup();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.type(screen.getByRole("textbox", { name: "Search project files" }), "drainQueue{Enter}");
    const result = within(await screen.findByRole("list", { name: "File results" })).getByRole("button");
    expect(searchProject).toHaveBeenCalledWith({
      scope: { kind: "thread", backend: "codex", threadId: "t1" }, query: "drainQueue", semantic: true, limit: 20,
    });
    for (const text of ["src/queue.ts:5–40", "Symbol definition", "Text #1", "Meaning #3", "Same text in src/copy.ts:9"]) {
      expect(result.textContent).toContain(text);
    }
    expect(screen.getByText("Compared 128 passages by meaning, not the whole project")).toBeTruthy();
    await user.click(result);
    expect(openApplication).toHaveBeenCalledWith({
      applicationId: "vscode", kind: "editor", targetPath: "/work/app/src/queue.ts", targetLine: 5,
    });
  });

  it("names a project by key, and can leave the model out", async () => {
    const { searchProject, user } = setup({ thread: false });
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(await screen.findByRole("combobox", { name: /Project to search/u }));
    await user.click(await screen.findByRole("option", { name: /site/u }));
    await user.click(screen.getByRole("checkbox", { name: /match by meaning/u }));
    await user.type(screen.getByRole("textbox", { name: "Search project files" }), "queue{Enter}");
    await waitFor(() => expect(searchProject).toHaveBeenCalledWith({
      scope: { kind: "project", directoryKey: "directory:/work/site" }, query: "queue", semantic: false, limit: 20,
    }));
  });

  it("keeps the results for Back, and shows the owner's reason when a search fails", async () => {
    let fail = false;
    const { api, files, state, user, view } = setup({ search: async () => {
      if (fail) throw new Error("Error invoking remote method 'project-search:search': ProjectSearchError: Project search needs a Git repository.");
      return RESPONSE;
    } });
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.type(screen.getByRole("textbox", { name: "Search project files" }), "drainQueue{Enter}");
    await screen.findByRole("list", { name: "File results" });
    view.unmount();
    render(<ThreadSearchPanel onOpenResult={vi.fn()} desktopApi={api} state={state} files={files} />);
    expect(screen.getByRole("list", { name: "File results" })).toBeTruthy();
    fail = true;
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Project search needs a Git repository.");
  });

  it("offers threads only where the files are on another machine", () => {
    const { api } = setup();
    cleanup();
    render(<ThreadSearchPanel onOpenResult={vi.fn()} desktopApi={{ ...api, searchProject: undefined }} files={{}} />);
    expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
  });
});
