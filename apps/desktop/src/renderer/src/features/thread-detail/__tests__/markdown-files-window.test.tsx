import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadMarkdownFileViewerSnapshotResponse } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { MarkdownFilesWindow } from "../MarkdownFilesWindow";

describe("MarkdownFilesWindow", () => {
  afterEach(() => {
    delete (window as Window & { pwragent?: DesktopApi }).pwragent;
    window.location.hash = "";
  });

  it.each([
    { remote: false, kind: "Markdown" },
    { remote: true, kind: "Markdown" },
    { remote: false, kind: "JSON" },
    { remote: true, kind: "JSON" },
  ])("renders the selected $kind file (remote: $remote)", async ({ remote, kind }) => {
    const fileName = kind === "JSON" ? "widget.json" : "plan.md";
    const federationTarget = remote ? { scope: "remote" as const, instanceId: "owner" } : undefined;
    const thread = { backend: "codex" as const, threadId: "thread-1" };
    window.location.hash = "#files/codex%3Athread-1";
    const snapshotResponse: ReadMarkdownFileViewerSnapshotResponse = {
      snapshot: {
        context: {
          federationTarget,
          thread,
          key: "codex:thread-1",
          title: "Files - Slack-to-Agent automation plan",
          threadTitle: "Slack-to-Agent automation plan",
          projectPath: "/repo/PwrAgent",
        },
        editorApplication: {
          id: "vscode",
          kind: "editor",
          name: "VS Code",
          source: "application",
          appPath: "/Applications/Visual Studio Code.app",
          canOpenWorkspace: true,
        },
        files: [
          {
            path: `/repo/PwrAgent/docs/${fileName}`,
            label: `docs/${fileName}`,
          },
        ],
        selectedPath: `/repo/PwrAgent/docs/${fileName}`,
      },
    };
    const saveMarkdownCopy = vi.fn(async () => false as const);
    const readMarkdownFileViewerSnapshot = vi.fn(async () => snapshotResponse);
    const readMarkdownFile = vi.fn(async () => ({
      path: `/repo/PwrAgent/docs/${fileName}`,
      content: kind === "JSON" ? '{"title":"Widget"}' : "# Plan\n\nShip it. See [source](/repo/PwrAgent/src/foo.ts:12).",
    }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));

    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      openApplication,
      saveMarkdownCopy,
      readMarkdownFile,
      readMarkdownFileViewerSnapshot,
    };

    render(<MarkdownFilesWindow />);

    expect(
      await screen.findByRole("heading", { name: fileName }),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("PwrAgent > Slack-to-Agent automation plan > Files"),
    ).toBeInTheDocument();
    // The folder is shown once, beside the name, and copies the full path.
    expect(screen.getByRole("button", { name: "/repo/PwrAgent/docs, copy path" })).toHaveTextContent("/repo/PwrAgent/docs");
    if (kind === "JSON") {
      expect(screen.queryByRole("button", { name: /Save As/ })).toBeNull();
      expect(await screen.findByLabelText("JSON contents")).toHaveTextContent('"title": "Widget"');
    } else {
      expect(await screen.findByRole("heading", { name: "Plan" })).toBeInTheDocument();
      await act(async () => { fireEvent.keyDown(window, { key: "s", metaKey: true }); });
      expect(saveMarkdownCopy).toHaveBeenCalledWith({ name: fileName, content: (await readMarkdownFile.mock.results[0].value).content });
      expect(readMarkdownFile).toHaveBeenCalledTimes(1);
    }
    await waitFor(() => {
      expect(readMarkdownFileViewerSnapshot).toHaveBeenCalledWith({
        contextKey: "codex:thread-1",
      });
      expect(readMarkdownFile).toHaveBeenCalledWith({
        ...(remote ? { federationTarget } : {}),
        thread,
        path: `/repo/PwrAgent/docs/${fileName}`,
      });
    });

    if (kind === "JSON") {
      screen.getByRole("button", { name: `Open file in VS Code: docs/${fileName}` }).click();
    } else {
      fireEvent.click(screen.getByRole("link", { name: "source" }), { altKey: true });
    }

    await waitFor(() => {
      expect(openApplication).toHaveBeenCalledWith({
        ...(remote ? { federationTarget } : {}),
        applicationId: "vscode",
        kind: "editor",
        targetPath: kind === "JSON" ? `/repo/PwrAgent/docs/${fileName}` : "/repo/PwrAgent/src/foo.ts",
        targetLine: kind === "JSON" ? undefined : 12,
        targetColumn: undefined,
      });
    });
  });

  it.each([false, true])("saves sidebar Markdown with only the required owner reads (remote: %s)", async (remote) => {
    window.location.hash = "#files/codex%3Athread-1";
    const thread = { backend: "codex" as const, threadId: "thread-1" };
    const federationTarget = remote ? { scope: "remote" as const, instanceId: "owner" } : undefined;
    const files = ["selected.md", "other.md", "denied.md"].map((label) => ({ label, path: `/repo/${label}` }));
    const readMarkdownFile = vi.fn(async ({ path }: { path: string }) => path.endsWith("denied.md")
      ? { path, error: "File pull disabled" }
      : { path, content: `# ${path}\n` });
    const saveMarkdownCopy = vi.fn<NonNullable<DesktopApi["saveMarkdownCopy"]>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ id: "receipt", name: "renamed.md" });
    const revealSavedMarkdownCopy = vi.fn(async () => true);
    const revealPath = vi.fn();
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      platform: "darwin",
      readMarkdownFile,
      saveMarkdownCopy,
      revealSavedMarkdownCopy,
      revealPath,
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      readMarkdownFileViewerSnapshot: async () => ({
        snapshot: {
          context: { key: "codex:thread-1", title: "Files", thread, federationTarget },
          selectedPath: files[0]!.path,
          files,
        },
      }),
    };
    render(<MarkdownFilesWindow />);
    const heading = await screen.findByRole("heading", { name: "/repo/selected.md" });
    const list = screen.getByRole("complementary", { name: "Open files" });
    async function saveRow(index: number) {
      fireEvent.contextMenu(within(list).getAllByRole("button")[index]!);
      const menu = await screen.findByRole("menu");
      const action = within(menu).getByRole("menuitem", { name: "Save As…" });
      await act(async () => { fireEvent.click(action); });
    }
    await saveRow(0);
    expect(saveMarkdownCopy).toHaveBeenCalledWith({ name: "selected.md", content: "# /repo/selected.md\n" });
    expect(readMarkdownFile).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    await saveRow(1);
    expect(readMarkdownFile).toHaveBeenCalledTimes(2);
    expect(readMarkdownFile).toHaveBeenLastCalledWith({
      path: "/repo/other.md", thread, ...(remote ? { federationTarget } : {}),
    });
    expect(saveMarkdownCopy).toHaveBeenLastCalledWith({ name: "other.md", content: "# /repo/other.md\n" });
    expect(screen.getByRole("status")).toHaveTextContent("Saved renamed.md");
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: /Reveal saved copy in Finder/ })); });
    expect(revealSavedMarkdownCopy).toHaveBeenCalledWith("receipt");
    expect(revealPath).not.toHaveBeenCalled();

    await saveRow(2);
    expect(screen.getByRole("alert")).toHaveTextContent("File pull disabled");
    expect(saveMarkdownCopy).toHaveBeenCalledTimes(2);
    expect(heading).toBeInTheDocument();
  });

  it("lists project files relative to the project with either path separator", async () => {
    window.location.hash = "#files/codex%3Athread-1";
    const files = [
      { path: "C:\\Users\\avery\\repo\\docs\\plan.md", label: "plan.md" },
      { path: "/repo/PwrAgent/docs/brief.md", label: "brief.md" },
      { path: "C:\\Users\\avery\\repository\\notes.md", label: "notes.md" },
    ];
    const snapshot = (projectPath: string) => ({
      snapshot: {
        context: {
          thread: { backend: "codex" as const, threadId: "thread-1" },
          key: "codex:thread-1",
          title: "Files - Plan",
          threadTitle: "Plan",
          projectPath,
        },
        files,
        selectedPath: files[0]!.path,
      },
    });
    let projectPath = "C:\\Users\\avery\\repo";
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      readMarkdownFile: async (request: { path: string }) => ({ path: request.path, content: "# Plan" }),
      readMarkdownFileViewerSnapshot: async () => snapshot(projectPath),
    };

    const { unmount } = render(<MarkdownFilesWindow />);
    const list = await screen.findByRole("complementary", { name: "Open files" });
    await waitFor(() => expect(within(list).getAllByRole("button")).toHaveLength(3));
    // A sibling folder that only shares the project's prefix is not inside it.
    expect(within(list).getAllByRole("button").map((row) => row.lastElementChild?.textContent)).toEqual([
      "docs\\plan.md",
      "/repo/PwrAgent/docs/brief.md",
      "C:\\Users\\avery\\repository\\notes.md",
    ]);
    unmount();

    // A project path with a trailing separator is the same folder.
    projectPath = "/repo/PwrAgent/";
    render(<MarkdownFilesWindow />);
    const posixList = await screen.findByRole("complementary", { name: "Open files" });
    await waitFor(() => expect(within(posixList).getAllByRole("button")[1]).toHaveTextContent("docs/brief.md"));
    expect(within(posixList).getAllByRole("button")[1]?.lastElementChild?.textContent).toBe("docs/brief.md");
  });

  it("puts an HTML page's permissions in the header row", async () => {
    window.location.hash = "#files/codex%3Athread-1";
    const path = "/repo/PwrAgent/docs/brief.html";
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      onHtmlPreviewNavigation: () => () => undefined,
      readHtmlPreviewAssets: async () => ({ assets: [], skipped: [] }),
      readMarkdownFile: async () => ({ path, content: '<p>Hi</p><img src="https://example.com/a.png">' }),
      readMarkdownFileViewerSnapshot: async () => ({
        snapshot: {
          context: {
            thread: { backend: "codex" as const, threadId: "thread-1" },
            key: "codex:thread-1",
            title: "Files - Brief",
            threadTitle: "Brief",
            projectPath: "/repo/PwrAgent",
          },
          files: [{ path, label: "docs/brief.html" }],
          selectedPath: path,
        },
      }),
    };

    const { container } = render(<MarkdownFilesWindow />);

    expect(await screen.findByRole("heading", { level: 1, name: "brief.html" })).toBeInTheDocument();
    const header = container.querySelector<HTMLElement>(".file-viewer-header")!;
    const scripts = await within(header).findByRole("switch", { name: "Scripts" });
    expect(scripts).toHaveAttribute("aria-checked", "false");
    expect(await within(header).findByText("1 blocked")).toBeInTheDocument();
    expect(container.querySelector(".html-preview__bar")).toBeNull();
  });
});
