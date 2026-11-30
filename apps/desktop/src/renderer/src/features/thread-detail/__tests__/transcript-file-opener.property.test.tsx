import { fireEvent, render } from "@testing-library/react";
import type { DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { scopeDesktopApiToFederationTarget } from "../../../lib/federation-desktop-api";
import { ThreadMarkdown } from "../ThreadMarkdown";

const applications: DesktopApplicationsSnapshot = {
  editors: [{
    id: "zed",
    kind: "editor",
    name: "Zed",
    source: "application",
    appPath: "/Applications/Zed.app",
    canOpenWorkspace: true,
  }],
  terminals: [],
  preferredEditorId: { value: "zed", source: "config" },
  preferredTerminalId: { value: "", source: "default" },
  gh: {
    enabled: { value: false, source: "default" },
    path: { value: "", source: "default" },
    discovery: { candidates: [] },
  },
  git: { path: { value: "", source: "default" }, discovery: { candidates: [] } },
};

function checkSystemOpen(path: string, suffix = "", fileUrl = false): void {
  const openApplication = vi.fn(async () => ({ opened: true as const }));
  const openPath = vi.fn(async () => ({ opened: true as const }));
  const view = render(<ThreadMarkdown
    applications={applications}
    desktopApi={{ openApplication, openPath }}
    text={`[Artifact](<${fileUrl ? "file://" : ""}${encodeURI(path)}${suffix}>)`}
  />);
  try {
    expect(fireEvent.click(view.getByRole("link", { name: "Artifact" }))).toBe(false);
    expect(openPath).toHaveBeenCalledExactlyOnceWith({ path });
    expect(openApplication).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
}

describe("transcript file opener", () => {
  it.each(["app", "exe", "zip", "unknown", "ts", "mp4", "gif", "webp", "pdf", "tex"])("opens .%s in the system default app", (extension) => {
    checkSystemOpen(`/repo/artifact.${extension}`);
  });

  // Opening a file is an OS decision, independent of its type, filename,
  // extension casing, URL encoding, or editor line/column annotations.
  it("keeps system routing independent of file type and link spelling", () => {
    fc.assert(fc.property(
      fc.oneof(fc.constantFrom("app", "exe", "zip", "ts", "md", "json", "pdf"), fc.stringMatching(/^[a-z]{1,10}$/)),
      fc.stringMatching(/^[a-zA-Z0-9 _-]{1,24}$/),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom("", ":17", ":17:3"),
      (extension, name, uppercase, fileUrl, suffix) => {
        checkSystemOpen(`/repo/folder.pdf/${name}.${uppercase ? extension.toUpperCase() : extension}`, suffix, fileUrl);
      },
    ), { numRuns: 50 });
  });

  it("honors the owner's non-previewable result regardless of the link's extension", async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.tuple(
        fc.stringMatching(/^[a-z]{1,12}$/),
        fc.constantFrom("json", "md", "yaml", "txt", "html", "csv"),
      ).map(([name, extension]) => `${name}.${extension}`), { minLength: 1, maxLength: 6 }),
      async (references) => {
        // A previewable symlink name can resolve to an unsupported target. The
        // owner's resolved eligibility, rather than the name, is authoritative.
        const files = references.map((reference) => ({
          reference, path: `/repo/${reference}`, previewable: false,
        }));
        const openPath = vi.fn(async () => ({ opened: true as const }));
        const readMarkdownFile = vi.fn(async () => ({ path: "", content: "" }));
        const view = render(<ThreadMarkdown
          desktopApi={{ openPath, readMarkdownFile, resolveTranscriptFiles: async () => ({ files }) }}
          fileViewerContext={{ key: "files", title: "Files", projectPath: "/repo" }}
          text={references.map((reference) => `\`${reference}\``).join(" ")}
        />);
        try {
          for (const file of files) {
            fireEvent.click(await view.findByRole("link", { name: file.reference }));
            expect(openPath).toHaveBeenLastCalledWith({ path: file.path });
          }
          expect(openPath).toHaveBeenCalledTimes(files.length);
          expect(readMarkdownFile).not.toHaveBeenCalled();
          expect(view.queryByRole("dialog")).toBeNull();
        } finally {
          view.unmount();
        }
      },
    ), { numRuns: 6 });
  });

  it.each([
    "source.TS", "notes.md", "events.ndjson",
    "main.py", ".env.local", "Makefile",
    "repaired.app", "installer.exe", "archive.zip",
    "image.png", "document.pdf", "unknown.custom",
  ])("renders no inline editor button for %s and routes Alt+Click / right-click to the editor", async (name) => {
    const openPath = vi.fn(async () => ({ opened: true as const }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const path = `/repo/${name}`;
    const view = render(<ThreadMarkdown applications={applications}
      desktopApi={{ openPath, openApplication }} text={`[Artifact](${path}:17:3)`} />);
    try {
      expect(view.container.querySelector(".thread-markdown__editor-link")).toBeNull();
      const link = view.getByRole("link", { name: "Artifact" });
      fireEvent.click(link);
      expect(openPath).toHaveBeenCalledExactlyOnceWith({ path });
      expect(openApplication).not.toHaveBeenCalled();

      fireEvent.click(link, { altKey: true });
      expect(openApplication).toHaveBeenCalledExactlyOnceWith({
        applicationId: "zed", kind: "editor", targetPath: path, targetLine: 17, targetColumn: 3,
      });
      expect(openPath).toHaveBeenCalledTimes(1);

      openApplication.mockClear();
      fireEvent.contextMenu(link);
      const menu = await view.findByRole("menu", { name: "File actions for Artifact" });
      fireEvent.click(menu.querySelector('[role="menuitem"]')!);
      expect(openApplication).toHaveBeenCalledExactlyOnceWith({
        applicationId: "zed", kind: "editor", targetPath: path, targetLine: 17, targetColumn: 3,
      });
    } finally {
      view.unmount();
    }
  });

  it("opens previewable source code files in-app with #L line ranges and never previews denied secret paths", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("ts", "tsx", "py", "rs", "go", "css"),
      fc.integer({ min: 1, max: 3 }),
      fc.integer({ min: 1, max: 3 }),
      async (ext, start, end) => {
        const path = `/repo/src/sample.${ext}`;
        const openPath = vi.fn(async () => ({ opened: true as const }));
        const readMarkdownFile = vi.fn(async () => ({ path, content: "one\ntwo\nthree\n" }));
        const view = render(
          <ThreadMarkdown
            applications={applications}
            desktopApi={{ openPath, readMarkdownFile }}
            text={`[sample.${ext}](${path}#L${start}-L${end}) and [.env](/repo/.env)`}
          />,
        );
        try {
          expect(view.container.querySelector(".thread-markdown__editor-link")).toBeNull();
          fireEvent.click(view.getByRole("link", { name: ".env" }));
          expect(openPath).toHaveBeenCalledExactlyOnceWith({ path: "/repo/.env" });
          expect(readMarkdownFile).not.toHaveBeenCalled();

          fireEvent.click(view.getByRole("link", { name: `sample.${ext}` }));
          const dialog = await view.findByRole("dialog", { name: `Code document: sample.${ext}` });
          expect(readMarkdownFile).toHaveBeenCalledWith({ path });
          const expectedMin = Math.min(start, end);
          const expectedMax = Math.max(start, end);
          const expectedLines = Array.from(
            { length: expectedMax - expectedMin + 1 },
            (_, offset) => String(expectedMin + offset),
          );
          expect(
            [...dialog.querySelectorAll('[data-state="target"]')].map((line) => line.getAttribute("data-line")),
          ).toEqual(expectedLines);
        } finally {
          view.unmount();
        }
      },
    ), { numRuns: 5 });
  });

  it("uses the OS default when no editor is available", () => {
    const openPath = vi.fn(async () => ({ opened: true as const }));
    const view = render(<ThreadMarkdown desktopApi={{ openPath }} text="[Source](/repo/main.ts:12)" />);
    fireEvent.click(view.getByRole("link", { name: "Source" }));
    expect(openPath).toHaveBeenCalledExactlyOnceWith({ path: "/repo/main.ts" });
    expect(view.queryByRole("button")).toBeNull();
  });

  it("does not open a remote owner's media path on the viewer's machine", () => {
    const openPath = vi.fn(async () => ({ opened: true as const }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const view = render(<ThreadMarkdown
      applications={applications}
      desktopApi={scopeDesktopApiToFederationTarget({ openPath, openApplication }, {
        scope: "remote",
        instanceId: "owner",
      })}
      text="[Artifact](/remote/movie.mp4)"
    />);
    expect(fireEvent.click(view.getByRole("link", { name: "Artifact" }))).toBe(false);
    expect(openPath).not.toHaveBeenCalled();
    expect(openApplication).not.toHaveBeenCalled();
  });
});
