import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transcriptFileReference } from "@pwragent/shared/transcript-file-reference";
import {
  type DesktopApplicationsSnapshot,
  type ResolveTranscriptFilesRequest,
  type ResolveTranscriptFilesResponse,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { DataTooltipLayer } from "../../../lib/DataTooltipLayer";
import { scopeDesktopApiToFederationTarget } from "../../../lib/federation-desktop-api";
import { useTranscriptFiles } from "../useTranscriptFiles";
import { ThreadMarkdown } from "../ThreadMarkdown";

vi.mock("@pwragent/shared/transcript-file-reference", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pwragent/shared/transcript-file-reference")>();
  return { ...actual, transcriptFileReference: vi.fn(actual.transcriptFileReference) };
});

afterEach(() => vi.mocked(transcriptFileReference).mockClear());

const applications: DesktopApplicationsSnapshot = {
  editors: [{ id: "code", kind: "editor", name: "VS Code", source: "application", appPath: "/fixture/Code.app", canOpenWorkspace: true }],
  terminals: [],
  preferredEditorId: { value: "code", source: "config" },
  preferredTerminalId: { value: "", source: "default" },
  gh: { enabled: { value: false, source: "default" }, path: { value: "", source: "default" }, discovery: { candidates: [] } },
  git: { path: { value: "", source: "default" }, discovery: { candidates: [] } },
};
const context = { key: "thread-1", title: "Files", projectPath: "/owner/project", thread: { backend: "acp:grok" as const, threadId: "thread-1" } };

describe("inline file links", () => {
  it("keeps filenames literal on surfaces without an owning file context", () => {
    const resolveTranscriptFiles = vi.fn();
    render(<ThreadMarkdown desktopApi={{ resolveTranscriptFiles }} text="Read `/owner/notes.md`." />);
    expect(resolveTranscriptFiles).not.toHaveBeenCalled();
    expect(screen.queryByRole("link")).toBeNull();
  });
  it("collects only unlinked inline-code filenames, including tables, and deduplicates them", async () => {
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [] }));
    render(<ThreadMarkdown desktopApi={{ resolveTranscriptFiles }} fileViewerContext={context} text={[
      "Read `research/pwr-video-pilot/NOTES.md` and `research/pwr-video-pilot/NOTES.md`.",
      "[`linked.md`](/explicit.md) and `seek(t)` and `#000000` and `npm install` and `https://example.com/doc.md`.",
      "```", "fenced.md", "```",
      "| File |", "| --- |", "| `code.ts:3:2` |",
      "[reference.md][ref]", "[ref]: /ref.md",
    ].join("\n")} />);
    await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalledTimes(1));
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({ references: ["research/pwr-video-pilot/NOTES.md", "code.ts:3:2"] }));
  });

  it("renders a file link quoted in a code span as that link once the owner finds the file", async () => {
    // Gemini-family models quote whole links, and CommonMark keeps the span literal.
    const path = "/owner/project/src/app.rs";
    const reference = `${path}#L5-L9`;
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references
        .filter((candidate) => candidate === reference)
        .map(() => ({ reference, path, line: 5, endLine: 9, previewable: true })),
    }));
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles }} text={[
      "In `[app.rs](file:///owner/project/src/app.rs#L5-L9)`,",
      "`[gone.rs](file:///owner/project/src/gone.rs)`, and `[docs](https://example.com/a.md)`.",
    ].join(" ")} />);
    const link = await screen.findByRole("link", { name: "app.rs" });
    expect(link).toHaveAttribute("href", "file:///owner/project/src/app.rs#L5-L9");
    expect(link.closest("code")).toBeNull();
    expect(link.querySelector("code")).toBeNull();
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({
      references: [reference, "/owner/project/src/gone.rs"],
    }));
    // A missing file and a web link stay the code the model wrote.
    expect(screen.getByText("[gone.rs](file:///owner/project/src/gone.rs)").tagName).toBe("CODE");
    expect(screen.getByText("[docs](https://example.com/a.md)").tagName).toBe("CODE");
    expect(screen.queryByRole("link", { name: "gone.rs" })).toBeNull();
  });

  // Shrunk counterexamples from quoted-file-links.property.test.tsx.
  it.each([
    {
      name: "a code label inside a double-backtick span, with a link title",
      text: "``[`a a.md`](<file:///repo/a a/a a.md> \"Open\")``",
      path: "/repo/a a/a a.md",
      label: "a a.md",
      labelIsCode: true,
    },
    {
      name: "an unencoded non-ASCII destination",
      text: "`[A.rs](file:///repo/aéa/a+a/A.rs)`",
      path: "/repo/aéa/a+a/A.rs",
      label: "A.rs",
      labelIsCode: false,
    },
  ])("unwraps $name to the link the parser would build", async ({ text, path, label, labelIsCode }) => {
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references.map((reference) => ({ reference, path, previewable: false })),
    }));
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles }} text={text} />);
    const link = await screen.findByRole("link", { name: label });
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({ references: [path] }));
    expect(link).toHaveTextContent(new RegExp(`^${label}$`));
    expect(Boolean(link.querySelector("code"))).toBe(labelIsCode);
  });

  // Shrunk counterexamples from quoted-file-links.property.test.tsx.
  it.each([
    { name: "a bare file name with a line suffix", destination: "B.rs:12", reference: "./B.rs:12", path: "/owner/project/B.rs" },
    { name: "an encoded non-ASCII name", destination: "a%C3%A9a.rs", reference: "./aéa.rs", path: "/owner/project/aéa.rs" },
    { name: "a nested path with a range", destination: "src/app.rs#L5-L9", reference: "src/app.rs#L5-L9", path: "/owner/project/src/app.rs" },
  ])("opens a relative link to $name from the thread's directory, quoted or not", async ({ destination, reference, path }) => {
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references
        .filter((candidate) => candidate === reference)
        .map(() => ({ reference, path, previewable: false })),
    }));
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles }}
      text={`See [plain](${destination}) and \`[quoted](${destination})\`.`} />);
    for (const name of ["plain", "quoted"]) {
      const link = await screen.findByRole("link", { name });
      expect(decodeURIComponent(link.getAttribute("href") ?? "")).toMatch(new RegExp(`^file://${path}(#|$)`));
    }
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({ references: [reference] }));
  });

  it("opens a relative image link the owner materialized in the lightbox, not the text reader", async () => {
    // Shipped counterexample: a relative flame-graph link opened as SVG source.
    const path = "/owner/project/ci/scheduler/target/burst.svg";
    const reference = "ci/scheduler/target/burst.svg";
    const imagePart = {
      type: "image" as const,
      url: "pwragent-image://local/burst.svg",
      sourceUrl: `file://${path}`,
      alt: "Burst flame graph",
    };
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references
        .filter((candidate) => candidate === reference)
        .map(() => ({ reference, path, previewable: true })),
    }));
    const readMarkdownFile = vi.fn();
    const onOpenImage = vi.fn();
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles, readMarkdownFile }}
      imageParts={[imagePart]} onOpenImage={onOpenImage}
      text={`- [Burst flame graph](${reference})`} />);
    fireEvent.click(await screen.findByRole("link", { name: "Burst flame graph" }));
    expect(onOpenImage).toHaveBeenCalledWith(imagePart);
    expect(readMarkdownFile).not.toHaveBeenCalled();
  });

  it("leaves a relative link as text when the owner answers with a path it cannot open", async () => {
    // An owner must answer with an absolute path. A relative one has no URL,
    // and once rendered the link back into itself without end.
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references.map((reference) => ({ reference, path: "src/app.rs", previewable: false })),
    }));
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles }}
      text="See [plain](src/app.rs) and `[quoted](src/app.rs)`." />);
    await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.body).toHaveTextContent("See plain and [quoted](src/app.rs).");
  });

  it("resolves a relative link in a viewed document from the document's folder", async () => {
    const notes = "research/NOTES.md";
    const notesPath = `/owner/project/${notes}`;
    const planPath = "/owner/project/research/plan.md";
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references.flatMap((reference) => reference === notes
        ? [{ reference, path: notesPath, previewable: true }]
        : reference === planPath ? [{ reference, path: planPath, previewable: true }] : []),
    }));
    const readMarkdownFile = vi.fn(async () => ({ path: notesPath, content: "Next: [plan](plan.md)." }));
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles, readMarkdownFile }}
      text={`Notes: \`${notes}\`.`} />);
    fireEvent.click(await screen.findByRole("link", { name: notes }));
    const link = await within(await screen.findByRole("dialog")).findByRole("link", { name: "plan" });
    // Not `/owner/project/plan.md`: the link starts from NOTES.md's folder.
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({ references: [planPath] }));
    expect(link).toHaveAttribute("href", `file://${planPath}`);
  });

  it("asks the owner about a file whose name holds a literal escape", async () => {
    // `%aa` starts no UTF-8 character. Decoding the destination used to give
    // up on the whole string, so `#L5` stayed `%23L5` and the owner was asked
    // about a file that does not exist.
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references
        .filter((reference) => reference === "/repo/a%aa.rs#L5")
        .map((reference) => ({ reference, path: "/repo/a%aa.rs", line: 5, previewable: false })),
    }));
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles }} text="See `[a.rs](/repo/a%aa.rs#L5)`." />);
    const link = await screen.findByRole("link", { name: "a.rs" });
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({ references: ["/repo/a%aa.rs#L5"] }));
    expect(link).toHaveAttribute("data-tooltip", expect.stringContaining("a%aa.rs"));
  });

  it("hydrates the reported relative Markdown paths and opens preview and detached viewers", async () => {
    const reference = "research/pwr-video-pilot/NOTES.md";
    const path = `/owner/project/${reference}`;
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference, path, previewable: true }] }));
    const readMarkdownFile = vi.fn(async () => ({ path, content: "# Pilot notes" }));
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles, readMarkdownFile, openMarkdownFileViewer }}
      text={`Notes: \`${reference}\` and \`research/pwr-video-pilot/PILOT.md\`.`} />);
    const chip = await screen.findByRole("link", { name: reference });
    // A file chip, not inline code: it says what a click does without the project prefix.
    expect(chip).toHaveClass("thread-markdown__file-chip");
    expect(chip).toHaveAttribute("data-tooltip", `Preview ${reference}`);
    fireEvent.click(chip);
    expect(await screen.findByRole("heading", { name: "Pilot notes" })).toBeInTheDocument();
    // The header names the file once, though the link text was its path.
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { level: 2, name: "NOTES.md" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "/owner/project/research/pwr-video-pilot, copy path" }))
      .toHaveTextContent(/^\/owner\/project\/research\/pwr-video-pilot$/);
    expect(within(dialog).queryByText(reference)).toBeNull();
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({
      references: [reference, "research/pwr-video-pilot/PILOT.md"], thread: context.thread, projectPath: context.projectPath,
    }));
    expect(readMarkdownFile).toHaveBeenCalledWith({ path, thread: context.thread });
    fireEvent.click(screen.getByRole("button", { name: "Open in detached files window" }));
    await waitFor(() => expect(openMarkdownFileViewer).toHaveBeenCalledWith(expect.objectContaining({
      context, file: { path, label: reference },
    })));
    expect(screen.queryByRole("link", { name: "research/pwr-video-pilot/PILOT.md" })).toBeNull();
  });

  it("copies a file chip's full path from its own button without opening the file", async () => {
    const reference = "scratch/Review Page.html";
    const path = `/owner/project/${reference}`;
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference, path, previewable: true }] }));
    const readMarkdownFile = vi.fn(async () => ({ path, content: "<p>Review</p>" }));
    const copyText = vi.fn(async () => undefined);
    render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles, readMarkdownFile, copyText }}
      text={`The page is at \`${reference}\`.`} />);
    await screen.findByRole("link", { name: reference });
    fireEvent.click(screen.getByRole("button", { name: `Copy path ${reference}` }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(path));
    expect(await screen.findByRole("button", { name: "Copied path" })).toBeInTheDocument();
    expect(readMarkdownFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a page the owner reports as the thread's own work with its scripts running", async () => {
    const pages = [
      { reference: "own.html", threadWorkspace: true, sandbox: "allow-scripts" },
      { reference: "other.html", threadWorkspace: false, sandbox: "" },
    ];
    for (const page of pages) {
      const path = `/owner/project/${page.reference}`;
      const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference: page.reference, path, previewable: true }] }));
      const readMarkdownFile = vi.fn(async () => ({
        path,
        content: "<script>draw()</script>",
        ...(page.threadWorkspace ? { threadWorkspace: true } : {}),
      }));
      const view = render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles, readMarkdownFile }}
        text={`Open \`${page.reference}\`.`} />);
      fireEvent.click(await screen.findByRole("link", { name: page.reference }));
      const frame = await screen.findByTitle(`HTML preview: ${page.reference}`);
      expect(frame.getAttribute("sandbox"), page.reference).toBe(page.sandbox);
      view.unmount();
    }
  });

  it("opens previewable source code chips in-app with #L line ranges and renders no inline editor badge", async () => {
    const reference = "src/code.ts#L2-L3";
    const path = "/owner/project/src/code.ts";
    const resolveTranscriptFiles = vi.fn(async () => ({
      files: [{ reference, path, line: 2, endLine: 3, previewable: true }],
    }));
    const readMarkdownFile = vi.fn(async () => ({
      path,
      content: "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n",
    }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const { container } = render(
      <ThreadMarkdown
        applications={applications}
        fileViewerContext={context}
        desktopApi={{ resolveTranscriptFiles, openApplication, readMarkdownFile, platform: "darwin" }}
        text={`Inspect \`${reference}\` and \`missing.md\`.`}
      />,
    );
    const chip = await screen.findByRole("link", { name: reference });
    expect(container.querySelector(".thread-markdown__editor-link")).toBeNull();
    expect(chip).toHaveAttribute(
      "data-tooltip",
      "Preview src/code.ts (Option+Click to open in VS Code)",
    );

    // Plain click opens in-app viewer scrolled to lines 2-3.
    fireEvent.click(chip);
    const dialog = await screen.findByRole("dialog", { name: `Code document: ${reference}` });
    expect(readMarkdownFile).toHaveBeenCalledWith({ path, thread: context.thread });
    expect(
      [...dialog.querySelectorAll('[data-state="target"]')].map((line) => line.getAttribute("data-line")),
    ).toEqual(["2", "3"]);
    expect(openApplication).not.toHaveBeenCalled();

    // Header one-click Open in Editor still works.
    fireEvent.click(within(dialog).getByRole("button", { name: `Open file in VS Code: ${reference}` }));
    expect(openApplication).toHaveBeenCalledWith({
      applicationId: "code",
      kind: "editor",
      targetPath: path,
      targetLine: 2,
      targetColumn: undefined,
    });
  });

  it("offers Open in Editor, Reveal, and Copy path in a right-click context menu and Alt+Click for editor launch", async () => {
    const reference = "src/code.ts:8:2";
    const path = "/owner/project/src/code.ts";
    const resolveTranscriptFiles = vi.fn(async () => ({
      files: [{ reference, path, line: 8, column: 2, previewable: true }],
    }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const revealPath = vi.fn(async () => ({ opened: true as const }));
    const copyText = vi.fn(async () => undefined);
    const readMarkdownFile = vi.fn(async () => ({ path, content: "export const x = 1;\n" }));
    const { container } = render(
      <ThreadMarkdown
        applications={applications}
        fileViewerContext={context}
        desktopApi={{ resolveTranscriptFiles, openApplication, revealPath, copyText, readMarkdownFile, platform: "darwin" }}
        text={`Open \`${reference}\`.`}
      />,
    );
    const chip = await screen.findByRole("link", { name: reference });
    expect(container.querySelector(".thread-markdown__editor-link")).toBeNull();

    // Alt/Option+Click jumps directly to the configured editor without opening the modal.
    fireEvent.click(chip, { altKey: true });
    expect(openApplication).toHaveBeenCalledWith({
      applicationId: "code",
      kind: "editor",
      targetPath: path,
      targetLine: 8,
      targetColumn: 2,
    });
    expect(readMarkdownFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Right-click opens context menu with Open in VS Code, Preview, Reveal in Finder, Copy path.
    openApplication.mockClear();
    fireEvent.contextMenu(chip, { clientX: 120, clientY: 140 });
    const menu = await screen.findByRole("menu", { name: `File actions for ${reference}` });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Open in VS Code/ }));
    expect(openApplication).toHaveBeenCalledWith({
      applicationId: "code",
      kind: "editor",
      targetPath: path,
      targetLine: 8,
      targetColumn: 2,
    });

    fireEvent.contextMenu(chip, { clientX: 120, clientY: 140 });
    const menu2 = await screen.findByRole("menu", { name: `File actions for ${reference}` });
    fireEvent.click(within(menu2).getByRole("menuitem", { name: "Reveal in Finder" }));
    expect(revealPath).toHaveBeenCalledWith({ path });

    fireEvent.contextMenu(chip, { clientX: 120, clientY: 140 });
    const menu3 = await screen.findByRole("menu", { name: `File actions for ${reference}` });
    fireEvent.click(within(menu3).getByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(path));
  });

  it("offers right-click editor action and Alt+Click for non-previewable remote inline file tokens without an inline editor button", async () => {
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference: ".env.local:8:2", path: "/owner/project/.env.local", line: 8, column: 2, previewable: false }] }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const copyText = vi.fn(async () => undefined);
    const readMarkdownFile = vi.fn();
    const { container } = render(<ThreadMarkdown applications={applications} fileViewerContext={context}
      desktopApi={{ resolveTranscriptFiles, openApplication, copyText, readMarkdownFile }} text="Open `.env.local:8:2` and `missing.md`." />);
    await waitFor(() => expect(container.querySelector(".thread-markdown__file-link")).not.toBeNull());
    const token = screen.getByText(".env.local:8:2");
    expect(container.querySelector(".thread-markdown__editor-link")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();

    // Alt/Option+Click opens the editor directly without copying inline code.
    fireEvent.click(token, { altKey: true });
    expect(openApplication).toHaveBeenCalledExactlyOnceWith({
      applicationId: "code",
      kind: "editor",
      targetPath: "/owner/project/.env.local",
      targetLine: 8,
      targetColumn: 2,
    });
    expect(copyText).not.toHaveBeenCalled();

    openApplication.mockClear();
    fireEvent.contextMenu(token);
    const menu = await screen.findByRole("menu", { name: "File actions for .env.local:8:2" });
    expect(within(menu).queryByRole("menuitem", { name: "Preview in PwrAgent" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Open in VS Code/ }));
    expect(openApplication).toHaveBeenCalledWith({ applicationId: "code", kind: "editor", targetPath: "/owner/project/.env.local", targetLine: 8, targetColumn: 2 });
    expect(readMarkdownFile).not.toHaveBeenCalled();
  });

  it("restores keyboard focus to the focusable inline file chip on Escape and non-dialog item activation", async () => {
    const reference = "src/code.ts";
    const path = "/owner/project/src/code.ts";
    const resolveTranscriptFiles = vi.fn(async () => ({
      files: [{ reference, path, previewable: true }],
    }));
    const copyText = vi.fn(async () => undefined);
    const readMarkdownFile = vi.fn(async () => ({ path, content: "export const ok = true;\n" }));
    render(
      <ThreadMarkdown
        applications={applications}
        fileViewerContext={context}
        desktopApi={{ resolveTranscriptFiles, copyText, readMarkdownFile }}
        text={`Inspect \`${reference}\`.`}
      />,
    );

    const chip = await screen.findByRole("link", { name: reference });

    // Escape closes the menu and returns focus to the inline chip link.
    fireEvent.contextMenu(chip, { clientX: 100, clientY: 120 });
    const menu = await screen.findByRole("menu", { name: `File actions for ${reference}` });
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(chip);

    // Activating a non-dialog item (Copy path) also returns focus to the inline chip link.
    fireEvent.contextMenu(chip, { clientX: 100, clientY: 120 });
    const copyMenu = await screen.findByRole("menu", { name: `File actions for ${reference}` });
    const copyItem = within(copyMenu).getByRole("menuitem", { name: "Copy path" });
    copyItem.focus();
    fireEvent.click(copyItem);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(path));
    expect(document.activeElement).toBe(chip);
  });

  it("does not re-bind FileLinkContextMenu global listeners across streaming renders", async () => {
    const addWindowListener = vi.spyOn(window, "addEventListener");
    const addDocListener = vi.spyOn(document, "addEventListener");
    try {
      const readMarkdownFile = vi.fn(async () => ({ path: "/repo/src/main.ts", content: "export {};\n" }));
      const view = render(
        <ThreadMarkdown
          applications={applications}
          desktopApi={{ readMarkdownFile, openApplication: vi.fn(async () => ({ opened: true as const })) }}
          text="See [main.ts](/repo/src/main.ts)."
        />,
      );

      fireEvent.contextMenu(screen.getByRole("link", { name: "main.ts" }), { clientX: 50, clientY: 60 });
      await screen.findByRole("menu", { name: "File actions for main.ts" });

      addWindowListener.mockClear();
      addDocListener.mockClear();

      view.rerender(
        <ThreadMarkdown
          applications={applications}
          desktopApi={{ readMarkdownFile, openApplication: vi.fn(async () => ({ opened: true as const })) }}
          text="See [main.ts](/repo/src/main.ts). More streamed text."
        />,
      );

      const windowEvents = addWindowListener.mock.calls.map(([type]) => type);
      const docEvents = addDocListener.mock.calls.map(([type]) => type);
      expect(windowEvents.filter((type) => type === "resize" || type === "scroll")).toEqual([]);
      expect(docEvents.filter((type) => type === "pointerdown")).toEqual([]);
    } finally {
      addWindowListener.mockRestore();
      addDocListener.mockRestore();
    }
  });

  it.each([".env.local", "repaired.app", "unknown.custom"])("opens resolved non-previewable %s with the OS default and renders no inline editor badge", async (name) => {
    const path = `/owner/project/${name}`;
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference: name, path, previewable: false }] }));
    const openPath = vi.fn(async () => ({ opened: true as const }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const { container } = render(<ThreadMarkdown applications={applications} fileViewerContext={context}
      desktopApi={{ resolveTranscriptFiles, openPath, openApplication }} text={`Open \`${name}\`.`} />);
    fireEvent.click(await screen.findByRole("link", { name }));
    expect(openPath).toHaveBeenCalledExactlyOnceWith({ path });
    expect(openApplication).not.toHaveBeenCalled();
    expect(container.querySelector(".thread-markdown__editor-link")).toBeNull();
  });

  it("opens report.json through the OS when its symlink target cannot be previewed", async () => {
    const path = "/owner/project/report.json";
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference: "report.json", path, previewable: false }] }));
    const openPath = vi.fn(async () => ({ opened: true as const }));
    const readMarkdownFile = vi.fn(async () => ({ path, error: "This file type cannot be previewed." }));
    render(<ThreadMarkdown fileViewerContext={context}
      desktopApi={{ resolveTranscriptFiles, openPath, readMarkdownFile }} text="Open `report.json`." />);
    const chip = await screen.findByRole("link", { name: "report.json" });
    expect(chip).toHaveAttribute("data-tooltip", "Open report.json");
    fireEvent.click(chip);
    expect(openPath).toHaveBeenCalledExactlyOnceWith({ path });
    expect(readMarkdownFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps retry available after rejection and an unrelated successful batch", async () => {
    vi.useFakeTimers();
    const reference = "REPORT.md";
    const file = { reference, path: "/owner/REPORT.md", previewable: true };
    const resolveTranscriptFiles = vi.fn<NonNullable<DesktopApi["resolveTranscriptFiles"]>>()
      .mockResolvedValueOnce({ files: [], unavailable: { reason: "offline" } })
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValueOnce({ files: [] })
      .mockResolvedValueOnce({ files: [file] });
    const { result, unmount } = renderHook(() => useTranscriptFiles({ resolveTranscriptFiles }, {
      ...context, federationTarget: { scope: "remote", instanceId: "owner" },
    }));
    async function flush() {
      await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    }
    try {
      result.current.register(reference);
      await flush();
      expect(result.current.reasons.has(reference)).toBe(true);
      result.current.retry(reference);
      await flush();
      result.current.register("other.md");
      await flush();
      expect(result.current.reasons.has(reference)).toBe(true);
      result.current.retry(reference);
      await flush();
      expect(result.current.files.get(reference)).toEqual(file);
      expect(result.current.reasons.has(reference)).toBe(false);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("explains disabled file pull without treating an unverified name as a file", async () => {
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const resolveTranscriptFiles = vi.fn(async (): Promise<ResolveTranscriptFilesResponse> => ({
      files: [], unavailable: { reason: "disabled" as const, owner: "Linux / docker" },
    }));
    const readMarkdownFile = vi.fn();
    const copyText = vi.fn(async () => undefined);
    render(<ThreadMarkdown fileViewerContext={{ ...context, federationTarget }}
      desktopApi={{ resolveTranscriptFiles, readMarkdownFile, copyText }} text="Read `REPORT.md`." />);
    const button = screen.getByRole("button", { name: "REPORT.md, copy inline code" });
    await waitFor(() => expect(button).toHaveAttribute("aria-description", expect.stringContaining("Linux / docker")));
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.contextMenu(button);
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveTextContent("Allow file pull");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy path", "Try again"]);
    resolveTranscriptFiles.mockResolvedValueOnce({
      files: [{ reference: "REPORT.md", path: "/remote/REPORT.md", previewable: true }],
    });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "REPORT.md" })).toBeInTheDocument();
    expect(readMarkdownFile).not.toHaveBeenCalled();
  });

  it("dismisses a pending remote Save As without opening the picker after the owner responds", async () => {
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const path = "/remote/notes.md";
    const resolveTranscriptFiles = async () => ({ files: [{ reference: "notes.md", path, previewable: true }] });
    let finish!: (result: { path: string; content: string }) => void;
    const readMarkdownFile = () => new Promise<{ path: string; content: string }>((resolve) => { finish = resolve; });
    const saveMarkdownCopy = vi.fn();
    render(<ThreadMarkdown fileViewerContext={{ ...context, federationTarget }}
      desktopApi={{ resolveTranscriptFiles, readMarkdownFile, saveMarkdownCopy }} text="Read `notes.md`." />);
    fireEvent.contextMenu(await screen.findByRole("link", { name: "notes.md" }));
    const save = await screen.findByRole("menuitem", { name: "Save As…" });
    fireEvent.click(save);
    fireEvent.keyDown(save, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => { finish({ path, content: "# Notes" }); });
    expect(saveMarkdownCopy).not.toHaveBeenCalled();
  });

  it("checks owner access for direct Save As and saves the loaded source without another pull", async () => {
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const path = "/remote/notes.md";
    const content = "# Remote notes\r\n";
    const resolveTranscriptFiles = async () => ({ files: [{ reference: "notes.md", path, previewable: true }] });
    const readMarkdownFile = vi.fn(async (): Promise<{ path: string; content?: string; error?: string }> => ({ path, content }))
      .mockResolvedValueOnce({ path, error: "Access revoked" });
    const saveMarkdownCopy = vi.fn<NonNullable<DesktopApi["saveMarkdownCopy"]>>().mockResolvedValue(false);
    const revealSavedMarkdownCopy = vi.fn(async () => true);
    render(<ThreadMarkdown fileViewerContext={{ ...context, federationTarget }}
      desktopApi={{ resolveTranscriptFiles, readMarkdownFile, saveMarkdownCopy, revealSavedMarkdownCopy, platform: "win32" }}
      text="Read `notes.md`." />);
    const link = await screen.findByRole("link", { name: "notes.md" });
    fireEvent.contextMenu(link);
    const save = await screen.findByRole("menuitem", { name: "Save As…" });
    fireEvent.click(save);
    expect(await screen.findByRole("alert")).toHaveTextContent("Access revoked");
    expect(saveMarkdownCopy).not.toHaveBeenCalled();
    expect(readMarkdownFile).toHaveBeenCalledWith({ path, thread: context.thread, federationTarget });
    fireEvent.click(save);
    await waitFor(() => expect(saveMarkdownCopy).toHaveBeenCalledWith({ name: "notes.md", content }));
    fireEvent.click(link);
    expect(screen.queryByRole("status")).toBeNull();
    saveMarkdownCopy.mockResolvedValueOnce({ id: "local-copy", name: "my-notes.md" });
    const headerSave = await screen.findByRole("button", { name: "Save As…: notes.md" });
    await act(async () => { fireEvent.click(headerSave); });
    expect(screen.getByRole("status")).toHaveTextContent("Saved my-notes.md");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reveal in File Explorer" })); });
    expect(revealSavedMarkdownCopy).toHaveBeenCalledWith("local-copy");
    expect(screen.queryByRole("status")).toBeNull();
    expect(saveMarkdownCopy).toHaveBeenCalledTimes(2);
    expect(readMarkdownFile).toHaveBeenCalledTimes(3);
  });

  it("sends stat, preview and editor requests to the remote owner", async () => {
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference: "notes.md", path: "/remote/notes.md", previewable: true }] }));
    const readMarkdownFile = vi.fn(async () => ({ path: "/remote/notes.md", content: "# Remote notes" }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const api = scopeDesktopApiToFederationTarget({ resolveTranscriptFiles, readMarkdownFile, openApplication } as unknown as DesktopApi, federationTarget);
    render(<ThreadMarkdown applications={applications} fileViewerContext={context} desktopApi={api} text="Read `notes.md`." />);
    fireEvent.click(await screen.findByRole("link", { name: "notes.md" }));
    expect(await screen.findByRole("heading", { name: "Remote notes" })).toBeInTheDocument();
    expect(resolveTranscriptFiles).toHaveBeenCalledWith(expect.objectContaining({ federationTarget, thread: context.thread }));
    expect(readMarkdownFile).toHaveBeenCalledWith({ path: "/remote/notes.md", thread: context.thread, federationTarget });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.contextMenu(screen.getByRole("link", { name: "notes.md" }));
    const menu = await screen.findByRole("menu", { name: "File actions for notes.md" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Open in VS Code/ }));
    expect(openApplication).toHaveBeenCalledWith(expect.objectContaining({ federationTarget, targetPath: "/remote/notes.md" }));
  });

  it("ignores late hydration after changing owner context", async () => {
    let finish: (result: ResolveTranscriptFilesResponse) => void = () => undefined;
    const resolveTranscriptFiles = vi.fn((request: ResolveTranscriptFilesRequest) => request.thread?.threadId === "thread-1"
      ? new Promise<ResolveTranscriptFilesResponse>((resolve) => { finish = resolve; })
      : Promise.resolve({ files: [] }));
    const api = { resolveTranscriptFiles, readMarkdownFile: vi.fn() };
    const view = render(<ThreadMarkdown fileViewerContext={context} desktopApi={api} text="Read `notes.md`." />);
    await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalledTimes(1));
    view.rerender(<ThreadMarkdown fileViewerContext={{ ...context, thread: { ...context.thread, threadId: "thread-2" } }} desktopApi={api} text="Read `notes.md`." />);
    await act(async () => finish({ files: [{ reference: "notes.md", path: "/old/notes.md", previewable: true }] }));
    expect(screen.queryByRole("link", { name: "notes.md" })).toBeNull();
  });

  it("does not restat unchanged candidates as surrounding text streams", async () => {
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [] }));
    const api = { resolveTranscriptFiles };
    const view = render(<ThreadMarkdown fileViewerContext={context} desktopApi={api} text="Read `notes.md`." />);
    await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalledTimes(1));
    view.rerender(<ThreadMarkdown fileViewerContext={{ ...context, title: "Renamed" }} desktopApi={api} text="Read `notes.md`. More prose." />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(resolveTranscriptFiles).toHaveBeenCalledTimes(1);
  });

  it("does not rescan candidates per appended character and stats only newly introduced filenames", async () => {
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [] }));
    const api = { resolveTranscriptFiles };
    const prefix = "Prose ".repeat(500) + "`notes.md` ";
    const view = render(<ThreadMarkdown fileViewerContext={context} desktopApi={api} text={prefix} />);
    await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalledTimes(1));
    for (let length = 1; length <= 150; length++) {
      view.rerender(<ThreadMarkdown fileViewerContext={context} desktopApi={api} text={prefix + "x".repeat(length)} />);
    }
    expect(transcriptFileReference).toHaveBeenCalledTimes(1);
    view.rerender(<ThreadMarkdown fileViewerContext={context} desktopApi={api} text={prefix + "x".repeat(150) + " `next.md`"} />);
    await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalledTimes(2));
    expect(transcriptFileReference).toHaveBeenCalledTimes(2);
    expect(resolveTranscriptFiles.mock.calls[1]).toEqual([expect.objectContaining({ references: ["next.md"] })]);
  });

  it("keeps batched hydration working through StrictMode effect cleanup", async () => {
    const resolveTranscriptFiles = vi.fn(async () => ({ files: [{ reference: "notes.md", path: "/owner/notes.md", previewable: true }] }));
    render(<StrictMode><ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles, readMarkdownFile: vi.fn() }} text="Read `notes.md`." /></StrictMode>);
    expect(await screen.findByRole("link", { name: "notes.md" })).toBeInTheDocument();
    expect(resolveTranscriptFiles).toHaveBeenCalledTimes(1);
  });

  it("dismisses an open DataTooltipLayer tooltip when opening the file link context menu via contextmenu", () => {
    render(
      <>
        <DataTooltipLayer />
        <ThreadMarkdown
          applications={applications}
          desktopApi={{
            readMarkdownFile: vi.fn(async ({ path }) => ({ path, content: "export const ok = true;\n" })),
            openApplication: vi.fn(async () => ({ opened: true as const })),
            revealPath: vi.fn(async () => ({ opened: true as const })),
            copyText: vi.fn(async () => undefined),
            platform: "darwin",
          }}
          text="Inspect [app.ts](/owner/project/app.ts)."
        />
      </>,
    );

    const link = screen.getByRole("link", { name: "app.ts" });
    fireEvent.pointerOver(link);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    fireEvent.contextMenu(link, { clientX: 60, clientY: 60 });
    expect(screen.getByRole("menu", { name: "File actions for app.ts" })).toBeInTheDocument();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("normalizes file:///C:/ and file://localhost/ URLs when opening source-code links", async () => {
    const readMarkdownFile = vi.fn(async ({ path }) => ({ path, content: "line1\nline2\n" }));
    render(
      <ThreadMarkdown
        desktopApi={{ readMarkdownFile }}
        text="See [main.ts](file:///C:/repo/main.ts#L1-L2) and [local.ts](file://localhost/repo/local.ts#L2)."
      />,
    );

    fireEvent.click(screen.getByRole("link", { name: "main.ts" }));
    expect(readMarkdownFile).toHaveBeenLastCalledWith({ path: "C:/repo/main.ts" });
    await screen.findByRole("dialog", { name: "Code document: main.ts" });
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.click(screen.getByRole("link", { name: "local.ts" }));
    expect(readMarkdownFile).toHaveBeenLastCalledWith({ path: "/repo/local.ts" });
    await screen.findByRole("dialog", { name: "Code document: local.ts" });
  });

  it("clears modalReturnFocusRef after closing a menu-opened file preview so later skill modals do not jump focus back", async () => {
    const readMarkdownFile = vi.fn(async ({ path }) => ({ path, content: "# Skill\n" }));
    render(
      <ThreadMarkdown
        applications={applications}
        desktopApi={{
          readMarkdownFile,
          openApplication: vi.fn(async () => ({ opened: true as const })),
          revealPath: vi.fn(async () => ({ opened: true as const })),
          copyText: vi.fn(async () => undefined),
          platform: "darwin",
        }}
        skills={[{ name: "release", path: "/owner/project/.agents/skills/release/SKILL.md", description: "Release" }]}
        text="Open [app.ts](/owner/project/app.ts) or `$release`."
      />,
    );

    const fileLink = screen.getByRole("link", { name: "app.ts" });
    fireEvent.contextMenu(fileLink, { clientX: 50, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Preview in PwrAgent" }));
    await screen.findByRole("dialog", { name: "Code document: app.ts" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(fileLink);

    // Open the skill modal from its context menu (whose menuitem unmounts on activation).
    const skillChip = screen.getByRole("button", { name: /View skill release/i });
    fireEvent.contextMenu(skillChip, { clientX: 80, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "View Skill Markdown" }));
    await screen.findByRole("dialog", { name: "Markdown document: $release" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).not.toBe(fileLink);
  });

  it("binds the leading FileIcon to the first glyph on wrapped chips and markdown links", async () => {
    const reference = "src/main/applications.ts";
    const resolveTranscriptFiles = vi.fn(async () => ({
      files: [{ reference, path: `/owner/project/${reference}`, previewable: true }],
    }));
    const { container } = render(
      <ThreadMarkdown
        desktopApi={{ resolveTranscriptFiles, readMarkdownFile: vi.fn() }}
        fileViewerContext={context}
        text="Compare `src/main/applications.ts` and [MarkdownFilesWindow.tsx](/owner/project/MarkdownFilesWindow.tsx)."
      />,
    );

    await screen.findByRole("link", { name: reference });
    const leads = [...container.querySelectorAll(".thread-markdown__file-icon-lead")];
    expect(leads).toHaveLength(2);
    expect(leads[0]?.textContent).toBe("s");
    expect(leads[0]?.querySelector("svg")).not.toBeNull();
    expect(leads[1]?.textContent).toBe("M");
    expect(leads[1]?.querySelector("svg")).not.toBeNull();
  });
});
