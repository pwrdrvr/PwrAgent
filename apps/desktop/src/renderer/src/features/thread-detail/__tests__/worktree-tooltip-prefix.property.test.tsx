import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
  ReadMarkdownFileViewerSnapshotResponse,
} from "@pwragent/shared/contracts/settings";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { EditedFileGroupList } from "../EditedFileGroupList";
import { LiveWorkRail } from "../LiveWorkRail";
import { MarkdownFilesWindow } from "../MarkdownFilesWindow";
import { ThreadMarkdown } from "../ThreadMarkdown";
import { TranscriptList } from "../TranscriptList";

const HOME_DIR = "/Users/fixture-operator";

const applications: DesktopApplicationsSnapshot = {
  editors: [
    {
      id: "vscode",
      kind: "editor",
      name: "VS Code",
      source: "application",
      appPath: "/Applications/Visual Studio Code.app",
      canOpenWorkspace: true,
    },
  ],
  terminals: [],
  preferredEditorId: { value: "vscode", source: "config" },
  preferredTerminalId: { value: "", source: "default" },
  gh: {
    enabled: { value: false, source: "default" },
    path: { value: "", source: "default" },
    discovery: { candidates: [] },
  },
  git: { path: { value: "", source: "default" }, discovery: { candidates: [] } },
};

const dirSegmentArb = fc.stringMatching(/^[a-z][a-z0-9_-]{1,10}$/);
const fileBaseArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{1,14}$/);
const worktreeIdArb = fc.stringMatching(/^[a-z0-9]{6,8}$/);

function setWindowHomeDir(homeDir: string | undefined): void {
  const target = window as Window & { __pwragentHomeDir?: string };
  if (homeDir === undefined) {
    delete target.__pwragentHomeDir;
  } else {
    target.__pwragentHomeDir = homeDir;
  }
}

afterEach(() => {
  setWindowHomeDir(undefined);
  delete (window as Window & { pwragent?: DesktopApi }).pwragent;
  window.location.hash = "";
});

describe("worktree tooltip prefix stripping", () => {
  // Pinned regression for the reported bug: hovering TranscriptList.tsx in a
  // worktree thread showed `~/.pwragent/worktrees/<id>/PwrAgnt/...`.
  it("strips the thread worktree prefix from explicit file-link tooltips in ThreadMarkdown", () => {
    setWindowHomeDir(HOME_DIR);
    const worktreeRoot = `${HOME_DIR}/.pwragent/worktrees/mx1y7knl/PwrAgnt`;
    const relativePath = "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx";
    const fullPath = `${worktreeRoot}/${relativePath}`;
    const fileViewerContext: MarkdownFileViewerContext = {
      key: "acp:antigravity:thread-1",
      title: "Files - Fix Flaky Lazy Image Race",
      projectPath: worktreeRoot,
      directoryPaths: [worktreeRoot, `${HOME_DIR}/pwrdrvr/PwrAgnt`],
      thread: { backend: "acp:antigravity", threadId: "thread-1" },
    };

    render(
      <ThreadMarkdown
        applications={applications}
        desktopApi={{
          openApplication: vi.fn(async () => ({ opened: true as const })),
          openPath: vi.fn(async () => ({ opened: true as const })),
          platform: "darwin",
          readMarkdownFile: vi.fn(async () => ({ path: fullPath, content: "export {};" })),
        }}
        fileViewerContext={fileViewerContext}
        text={`Cleaned up in [TranscriptList.tsx](file://${fullPath}).`}
      />,
    );

    const link = screen.getByRole("link", { name: "TranscriptList.tsx" });
    expect(link).toHaveAttribute(
      "data-tooltip",
      `Preview ${relativePath} (Option+Click to open in VS Code)`,
    );
  });

  it("strips worktree prefixes for every link spelling inside the worktree and preserves outside paths", () => {
    setWindowHomeDir(HOME_DIR);
    fc.assert(
      fc.property(
        worktreeIdArb,
        fc.array(dirSegmentArb, { minLength: 1, maxLength: 3, size: "max" }),
        fileBaseArb,
        fc.constantFrom("ts", "tsx", "md", "json"),
        fc.constantFrom("fileUrl", "absPath", "tildePath", "fileUrlLines", "absLineCol"),
        fc.boolean(),
        (wtId, dirs, base, ext, spelling, isInside) => {
          const worktreeRoot = `${HOME_DIR}/.pwragent/worktrees/${wtId}/PwrAgnt`;
          const siblingRoot = `${HOME_DIR}/.pwragent/worktrees/${wtId}/PwrAgnt-other`;
          const relativePath = `${dirs.join("/")}/${base}.${ext}`;
          const targetRoot = isInside ? worktreeRoot : siblingRoot;
          const absPath = `${targetRoot}/${relativePath}`;

          const href =
            spelling === "fileUrl"
              ? `file://${absPath}`
              : spelling === "absPath"
                ? absPath
                : spelling === "tildePath"
                  ? `~${absPath.slice(HOME_DIR.length)}`
                  : spelling === "fileUrlLines"
                    ? `file://${absPath}#L12-L20`
                    : `${absPath}:12:4`;

          const expectedDisplay = isInside
            ? relativePath
            : `~${absPath.slice(HOME_DIR.length)}`;

          const view = render(
            <ThreadMarkdown
              applications={applications}
              desktopApi={{
                openApplication: vi.fn(async () => ({ opened: true as const })),
                openPath: vi.fn(async () => ({ opened: true as const })),
                platform: "darwin",
                readMarkdownFile: vi.fn(async () => ({ path: absPath, content: "ok" })),
              }}
              fileViewerContext={{
                key: `thread:${wtId}`,
                title: "Files",
                projectPath: worktreeRoot,
              }}
              text={`Inspect [${base}.${ext}](${href}).`}
            />,
          );
          try {
            const link = view.getByRole("link");
            const tooltip = link.getAttribute("data-tooltip") ?? "";
            expect(tooltip).toBe(`Preview ${expectedDisplay} (Option+Click to open in VS Code)`);
            if (isInside) {
              expect(tooltip).not.toContain(worktreeRoot);
              expect(tooltip).not.toContain(`~/.pwragent/worktrees/${wtId}/`);
            }
          } finally {
            view.unmount();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("updates tooltips cleanly across dynamic thread workspace transitions (local -> worktree -> remote)", () => {
    setWindowHomeDir(HOME_DIR);
    const wtA = `${HOME_DIR}/.pwragent/worktrees/aaaa1111/PwrAgnt`;
    const wtB = `${HOME_DIR}/.pwragent/worktrees/bbbb2222/PwrAgnt`;
    const remoteWt = `${HOME_DIR}/.pwragent/worktrees/cccc3333/PwrAgnt`;
    const rel = "src/panel.tsx";
    const fileA = `${wtA}/${rel}`;
    const fileB = `${wtB}/${rel}`;
    const outsideInViewerHome = `${HOME_DIR}/other-repo/file.ts`;
    const text = `Links: [A](file://${fileA}), [B](file://${fileB}), [Out](file://${outsideInViewerHome}).`;
    const desktopApi = {
      openApplication: vi.fn(async () => ({ opened: true as const })),
      openPath: vi.fn(async () => ({ opened: true as const })),
      platform: "darwin" as const,
      readMarkdownFile: vi.fn(async () => ({ path: fileA, content: "export {};" })),
    };

    type Step = {
      directoryPaths: string[] | undefined;
      remote: boolean;
      expectedA: string;
      expectedB: string;
      expectedOut: string;
    };

    const steps: Step[] = [
      {
        directoryPaths: [wtA],
        remote: false,
        expectedA: rel,
        expectedB: `~/.pwragent/worktrees/bbbb2222/PwrAgnt/${rel}`,
        expectedOut: "~/other-repo/file.ts",
      },
      {
        directoryPaths: [wtB],
        remote: false,
        expectedA: `~/.pwragent/worktrees/aaaa1111/PwrAgnt/${rel}`,
        expectedB: rel,
        expectedOut: "~/other-repo/file.ts",
      },
      {
        directoryPaths: [wtA, wtB],
        remote: false,
        expectedA: rel,
        expectedB: rel,
        expectedOut: "~/other-repo/file.ts",
      },
      {
        // On a remote thread, files outside the remote worktree must not be
        // tildified with the local viewer's home directory.
        directoryPaths: [remoteWt],
        remote: true,
        expectedA: fileA,
        expectedB: fileB,
        expectedOut: outsideInViewerHome,
      },
    ];

    const renderStep = (step: Step) => (
      <ThreadMarkdown
        applications={applications}
        desktopApi={desktopApi}
        directoryPaths={step.directoryPaths}
        fileViewerContext={{
          key: "thread-model",
          title: "Files",
          ...(step.remote
            ? { federationTarget: { scope: "remote" as const, instanceId: "owner-box" } }
            : {}),
        }}
        text={text}
      />
    );

    const view = render(renderStep(steps[0]!));
    for (const step of steps) {
      view.rerender(renderStep(step));
      expect(screen.getByRole("link", { name: "A" })).toHaveAttribute(
        "data-tooltip",
        `Preview ${step.expectedA} (Option+Click to open in VS Code)`,
      );
      expect(screen.getByRole("link", { name: "B" })).toHaveAttribute(
        "data-tooltip",
        `Preview ${step.expectedB} (Option+Click to open in VS Code)`,
      );
      expect(screen.getByRole("link", { name: "Out" })).toHaveAttribute(
        "data-tooltip",
        `Preview ${step.expectedOut} (Option+Click to open in VS Code)`,
      );
    }
  });

  it("strips the worktree prefix from inline file chips and their copy tooltips", async () => {
    setWindowHomeDir(HOME_DIR);
    const worktreeRoot = `${HOME_DIR}/.pwragent/worktrees/mx1y7knl/PwrAgnt`;
    const relativePath = "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx";
    const fullPath = `${worktreeRoot}/${relativePath}`;

    render(
      <ThreadMarkdown
        applications={applications}
        desktopApi={{
          copyText: vi.fn(async () => undefined),
          openApplication: vi.fn(async () => ({ opened: true as const })),
          openPath: vi.fn(async () => ({ opened: true as const })),
          platform: "darwin",
          readMarkdownFile: vi.fn(async () => ({ path: fullPath, content: "export {};" })),
          resolveTranscriptFiles: vi.fn(async () => ({
            files: [{ reference: relativePath, path: fullPath, previewable: true }],
          })),
        }}
        fileViewerContext={{
          key: "thread-inline",
          title: "Files",
          projectPath: worktreeRoot,
          thread: { backend: "codex", threadId: "thread-inline" },
        }}
        text={`Updated \`${relativePath}\`.`}
      />,
    );

    const chip = await screen.findByRole("link", { name: relativePath });
    expect(chip).toHaveAttribute(
      "data-tooltip",
      `Preview ${relativePath} (Option+Click to open in VS Code)`,
    );
    expect(screen.getByRole("button", { name: `Copy path ${relativePath}` })).toBeInTheDocument();
  });

  it("strips the worktree prefix across TranscriptList entry types even when fileViewerContext.projectPath is the main repo", () => {
    setWindowHomeDir(HOME_DIR);
    const repoRoot = `${HOME_DIR}/pwrdrvr/PwrAgnt`;
    const worktreeRoot = `${HOME_DIR}/.pwragent/worktrees/mx1y7knl/PwrAgnt`;
    const relativePath = "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx";
    const fullPath = `${worktreeRoot}/${relativePath}`;
    const linkMarkdown = `See [TranscriptList.tsx](file://${fullPath}).`;

    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "msg-1",
        role: "assistant",
        text: linkMarkdown,
      },
      {
        type: "plan",
        id: "plan-1",
        steps: [],
        markdown: linkMarkdown,
      },
      {
        type: "reasoning",
        id: "reason-1",
        status: "completed",
        summary: [linkMarkdown],
        content: [linkMarkdown],
      },
      {
        type: "review",
        id: "review-1",
        status: "completed",
        review: "",
        output: {
          overall_explanation: linkMarkdown,
          overall_correctness: "patch is correct",
          overall_confidence_score: 0.95,
          findings: [
            {
              title: "Finding",
              body: linkMarkdown,
              confidence_score: 0.9,
              priority: 1,
              code_location: {
                absolute_file_path: fullPath,
                line_range: { start: 10, end: 12 },
              },
            },
          ],
        },
      },
    ];

    render(
      <TranscriptList
        applications={applications}
        desktopApi={{
          openApplication: vi.fn(async () => ({ opened: true as const })),
          openPath: vi.fn(async () => ({ opened: true as const })),
          platform: "darwin",
          readMarkdownFile: vi.fn(async () => ({ path: fullPath, content: "export {};" })),
        }}
        directoryPaths={[repoRoot, worktreeRoot]}
        entries={entries}
        fileViewerContext={{
          key: "codex:thread-1",
          title: "Files",
          projectPath: repoRoot,
        }}
        loading={false}
        loadingMore={false}
        onLoadOlder={vi.fn()}
        threadId="thread-1"
      />,
    );

    // Expand reasoning so its markdown link mounts too.
    const thoughtToggle = screen.queryByRole("button", { name: /Thought/i });
    if (thoughtToggle) {
      fireEvent.click(thoughtToggle);
    }

    const links = screen.getAllByRole("link", { name: "TranscriptList.tsx" });
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const link of links) {
      expect(link).toHaveAttribute(
        "data-tooltip",
        `Preview ${relativePath} (Option+Click to open in VS Code)`,
      );
    }
  });

  it("strips the worktree prefix in MarkdownFilesWindow sidebar and previewed markdown links", async () => {
    setWindowHomeDir(HOME_DIR);
    const repoRoot = `${HOME_DIR}/pwrdrvr/PwrAgnt`;
    const worktreeRoot = `${HOME_DIR}/.pwragent/worktrees/mx1y7knl/PwrAgnt`;
    const docRel = "docs/plan.md";
    const srcRel = "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx";
    const docPath = `${worktreeRoot}/${docRel}`;
    const srcPath = `${worktreeRoot}/${srcRel}`;
    window.location.hash = "#files/codex%3Athread-wt";

    const snapshotResponse: ReadMarkdownFileViewerSnapshotResponse = {
      snapshot: {
        context: {
          thread: { backend: "codex", threadId: "thread-wt" },
          key: "codex:thread-wt",
          title: "Files - Worktree thread",
          threadTitle: "Worktree thread",
          projectPath: repoRoot,
          directoryPaths: [worktreeRoot, repoRoot],
        },
        editorApplication: applications.editors[0],
        files: [{ path: docPath, label: docRel }],
        selectedPath: docPath,
      },
    };

    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      openApplication: vi.fn(async () => ({ opened: true as const })),
      platform: "darwin",
      readMarkdownFile: vi.fn(async () => ({
        path: docPath,
        content: `# Plan\n\nSee [TranscriptList.tsx](file://${srcPath}).`,
      })),
      readMarkdownFileViewerSnapshot: vi.fn(async () => snapshotResponse),
    };

    render(<MarkdownFilesWindow />);

    const sidebar = await screen.findByRole("complementary", { name: "Open files" });
    await waitFor(() => expect(within(sidebar).getAllByRole("button")).toHaveLength(1));
    expect(within(sidebar).getAllByRole("button")[0]?.lastElementChild?.textContent).toBe(docRel);

    const previewLink = await screen.findByRole("link", { name: "TranscriptList.tsx" });
    expect(previewLink).toHaveAttribute(
      "data-tooltip",
      `Preview ${srcRel} (Option+Click to open in VS Code)`,
    );
  });

  it("strips the worktree prefix from collapsed basename tooltips in EditedFileGroupList and LiveWorkRail", () => {
    const worktreeRoot = `${HOME_DIR}/.pwragent/worktrees/mx1y7knl/PwrAgnt`;
    const relativePath = "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx";
    const fullPath = `${worktreeRoot}/${relativePath}`;

    const { container: editedContainer } = render(
      <EditedFileGroupList
        groups={[
          {
            key: "turn-1",
            summary: "Edited 1 file",
            additions: 2,
            removals: 1,
            live: false,
            details: [
              {
                id: "edit-1",
                kind: "write",
                label: "TranscriptList.tsx",
                path: fullPath,
                fileDiff: {
                  kind: "update",
                  additions: 2,
                  removals: 1,
                  diff: "@@ -1 +1 @@\n-a\n+b",
                },
              },
            ],
          },
        ]}
        worktreeRoot={worktreeRoot}
      />,
    );
    expect(editedContainer.querySelector(".live-work-rail__file-path")).toHaveAttribute(
      "title",
      relativePath,
    );

    const { container: railContainer } = render(
      <LiveWorkRail
        changedFilesEntry={{
          type: "activity",
          id: "changed-1",
          summary: "Changed 1 file",
          details: [
            {
              id: "changed-1:file",
              kind: "write",
              label: "TranscriptList.tsx",
              path: fullPath,
            },
          ],
        }}
        editedFilesWorktreeRoot={worktreeRoot}
        pinned={false}
      />,
    );
    expect(railContainer.querySelector(".live-work-rail__file-path")).toHaveAttribute(
      "title",
      relativePath,
    );
  });

  it("does not tildify remote ChangedFilesSection tooltips with the local viewer homeDir", () => {
    setWindowHomeDir(HOME_DIR);
    const remoteWorktree = "/Users/remote-owner/.pwragent/worktrees/mx1y7knl/PwrAgnt";
    const remoteOutsideMatchingLocalHome = `${HOME_DIR}/remote-only/secret.ts`;

    const { container } = render(
      <LiveWorkRail
        changedFilesEntry={{
          type: "activity",
          id: "changed-remote-1",
          summary: "Changed 2 files",
          details: [
            {
              id: "changed-remote-1:inside",
              kind: "write",
              label: "TranscriptList.tsx",
              path: `${remoteWorktree}/src/TranscriptList.tsx`,
            },
            {
              id: "changed-remote-1:outside",
              kind: "write",
              label: "secret.ts",
              path: remoteOutsideMatchingLocalHome,
            },
          ],
        }}
        directoryPaths={[remoteWorktree]}
        fileViewerContext={{
          key: "remote:thread-1",
          title: "Files",
          federationTarget: { scope: "remote", instanceId: "owner-box" },
        }}
        pinned={false}
      />,
    );

    const titles = [...container.querySelectorAll(".live-work-rail__file-path")].map((el) =>
      el.getAttribute("title"),
    );
    expect(titles).toEqual(["src/TranscriptList.tsx", remoteOutsideMatchingLocalHome]);
  });

  it("preserves directoryPaths in fallbackFileViewerContext when popping out a detached Files window", async () => {
    const worktreeRoot = `${HOME_DIR}/.pwragent/worktrees/mx1y7knl/PwrAgnt`;
    const fullPath = `${worktreeRoot}/docs/plan.md`;
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));

    render(
      <ThreadMarkdown
        desktopApi={{
          openMarkdownFileViewer,
          readMarkdownFile: vi.fn(async () => ({ path: fullPath, content: "# Plan" })),
        }}
        directoryPaths={[worktreeRoot, `${HOME_DIR}/pwrdrvr/PwrAgnt`]}
        text={`Read [plan.md](file://${fullPath}).`}
      />,
    );

    fireEvent.click(screen.getByRole("link", { name: "plan.md" }));
    await screen.findByRole("heading", { name: "Plan" });
    fireEvent.click(screen.getByRole("button", { name: "Open in detached files window" }));

    await waitFor(() =>
      expect(openMarkdownFileViewer).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({
            projectPath: `${worktreeRoot}/docs`,
            directoryPaths: [worktreeRoot, `${HOME_DIR}/pwrdrvr/PwrAgnt`],
          }),
        }),
      ),
    );
  });
});
