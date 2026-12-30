import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureVisualizations } from "../visualization-snapshots";
import { registerApplicationIpcHandlers } from "../shell/ipc/applications";
import { APPLICATION_WORKSPACE_EXISTS_CHANNEL, MARKDOWN_FILE_READ_CHANNEL, MARKDOWN_COPY_SAVE_CHANNEL, MARKDOWN_COPY_REVEAL_CHANNEL, TRANSCRIPT_FILES_RESOLVE_CHANNEL } from "../../shared/ipc";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type {
  DesktopApplicationsSnapshot,
  OpenDesktopApplicationRequest,
  OpenDesktopApplicationResponse,
  ReadDesktopApplicationsRequest,
} from "@pwragent/shared/contracts/settings";

const remoteApplications: DesktopApplicationsSnapshot = {
  editors: [],
  terminals: [{
    id: "terminal",
    kind: "terminal",
    name: "Terminal",
    source: "application",
    appPath: "/System/Applications/Utilities/Terminal.app",
    canOpenWorkspace: true,
  }],
  preferredEditorId: { value: "", source: "default" },
  preferredTerminalId: { value: "", source: "default" },
  gh: {
    enabled: { value: false, source: "default" },
    path: { value: "", source: "default" },
    discovery: { candidates: [] },
  },
  git: {
    path: { value: "", source: "default" },
    discovery: { candidates: [] },
  },
};

const mocks = vi.hoisted(() => {
  const handlers = new Map<
    string,
    (...args: unknown[]) => Promise<unknown>
  >();
  const openApplication = vi.fn(
    async (): Promise<OpenDesktopApplicationResponse> => ({ opened: true }),
  );
  const readApplications = vi.fn(async () => remoteApplications);
  const remoteBackend = { openApplication, readApplications, applicationWorkspaceExists: vi.fn(async () => false) };
  return {
    handlers,
    showSaveDialog: vi.fn(),
    revealCopy: vi.fn(),
    fromWebContents: vi.fn(),
    openApplication,
    readApplications,
    resolveTranscriptFiles: vi.fn(async () => ({ files: [{ reference: "notes.md", path: "/owner/notes.md", previewable: true }] })),
    pullMarkdownFile: vi.fn(async () => ({ path: "/owner/page.html", content: "<script></script>", threadWorkspace: true })),
    resolveThread: vi.fn(async (): Promise<{ projectKey: string; linkedDirectories: never[] } | undefined> => ({
      projectKey: "/owner",
      linkedDirectories: [],
    })),
    discoverDesktopApplications: vi.fn(async () => remoteApplications),
    openDesktopApplication: vi.fn(
      async (): Promise<OpenDesktopApplicationResponse> => ({ opened: true }),
    ),
    remoteBackend,
    remoteBackendForTarget: vi.fn(() => remoteBackend),
    canAccessRemoteApplications: vi.fn(() => true),
    noteRemoteApplicationsScopeDenied: vi.fn(),
    showThreadFromToolOutputIncidentExplorer: vi.fn(),
    showToolOutputIncidentExplorerWindow: vi.fn(),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
  dialog: { showSaveDialog: mocks.showSaveDialog },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
        mocks.handlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      mocks.handlers.delete(channel);
    }),
  },
  shell: {
    openPath: vi.fn(async () => ""),
    showItemInFolder: mocks.revealCopy,
  },
}));

vi.mock("../settings/application-discovery", () => ({
  discoverDesktopApplications: mocks.discoverDesktopApplications,
  openDesktopApplication: mocks.openDesktopApplication,
}));

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    canAccessRemoteApplications: mocks.canAccessRemoteApplications,
    noteRemoteApplicationsScopeDenied: mocks.noteRemoteApplicationsScopeDenied,
    remoteBackend: mocks.remoteBackendForTarget,
    resolveTranscriptFiles: mocks.resolveTranscriptFiles,
    pullMarkdownFile: mocks.pullMarkdownFile,
  }),
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({ resolveThread: mocks.resolveThread }),
}));

vi.mock("../shell/markdown-files-window", () => ({
  readMarkdownFileViewerSnapshot: vi.fn(),
  showMarkdownFileViewerWindow: vi.fn(),
}));

vi.mock("../shell/subagent-transcript-window", () => ({
  showSubAgentTranscriptWindow: vi.fn(),
}));

vi.mock("../shell/tool-output-incident-explorer-window", () => ({
  showThreadFromToolOutputIncidentExplorer:
    mocks.showThreadFromToolOutputIncidentExplorer,
  showToolOutputIncidentExplorerWindow:
    mocks.showToolOutputIncidentExplorerWindow,
}));

describe("application IPC", () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.resolveThread.mockClear();
    mocks.resolveTranscriptFiles.mockClear();
    mocks.openApplication.mockClear();
    mocks.readApplications.mockClear();
    mocks.discoverDesktopApplications.mockClear();
    mocks.openDesktopApplication.mockClear();
    mocks.remoteBackendForTarget.mockClear();
    mocks.remoteBackend.applicationWorkspaceExists.mockClear();
    mocks.canAccessRemoteApplications.mockReset();
    mocks.canAccessRemoteApplications.mockReturnValue(true);
    mocks.noteRemoteApplicationsScopeDenied.mockClear();
    mocks.showThreadFromToolOutputIncidentExplorer.mockClear();
    mocks.showToolOutputIncidentExplorerWindow.mockClear();
  });

  it("leaves the original document intact and no staging file after a partial write fails", async () => {
    registerApplicationIpcHandlers();
    const save = mocks.handlers.get(MARKDOWN_COPY_SAVE_CHANNEL);
    const root = await mkdtemp(path.join(os.tmpdir(), "markdown-overwrite-"));
    try {
      const filePath = path.join(root, "existing.md");
      await writeFile(filePath, "original");
      mocks.fromWebContents.mockReturnValueOnce({});
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath });
      const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      vi.mocked(writeFile).mockImplementationOnce(async (target) => {
        await fs.writeFile(target, "partial");
        throw new Error("ENOSPC");
      });
      await expect(save?.({ sender: {} }, { name: "copy.md", content: "complete" })).rejects.toThrow("ENOSPC");
      expect(await readFile(filePath, "utf8")).toBe("original");
      expect(await readdir(root)).toEqual(["existing.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans up the staged copy if the destination cannot be replaced", async () => {
    registerApplicationIpcHandlers();
    const save = mocks.handlers.get(MARKDOWN_COPY_SAVE_CHANNEL);
    const root = await mkdtemp(path.join(os.tmpdir(), "markdown-replace-"));
    try {
      // A directory appeared at the chosen path before the save completed.
      const filePath = path.join(root, "existing.md");
      await mkdir(filePath);
      mocks.fromWebContents.mockReturnValueOnce({});
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath });
      await expect(save?.({ sender: {} }, { name: "copy.md", content: "complete" })).rejects.toThrow();
      expect(await readdir(root)).toEqual(["existing.md"]);
      expect(await readdir(filePath)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes the displayed source only to a confirmed viewer destination", async () => {
    registerApplicationIpcHandlers();
    const save = mocks.handlers.get(MARKDOWN_COPY_SAVE_CHANNEL);
    mocks.fromWebContents.mockReturnValueOnce({}).mockReturnValueOnce({});
    expect(save).toBeDefined();
    const root = await mkdtemp(path.join(os.tmpdir(), "markdown-copy-"));
    try {
      const filePath = path.join(root, "local.md");
      const request = { name: "../remote/report (1).md", content: "# Notes 📝\r\n" };
      await writeFile(filePath, "original");
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath });
      expect(await save?.({ sender: {} }, request)).toBe(false);
      expect(await readFile(filePath, "utf8")).toBe("original");
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath });
      const sender = {};
      const saved = await save?.({ sender }, request) as { id: string; name: string };
      expect(saved).toEqual({ name: "local.md", id: expect.any(String) });
      const reveal = mocks.handlers.get(MARKDOWN_COPY_REVEAL_CHANNEL);
      expect(await reveal?.({ sender: {} }, saved.id)).toBe(false);
      expect(await reveal?.({ sender }, request.name)).toBe(false);
      expect(mocks.revealCopy).not.toHaveBeenCalled();
      expect(await reveal?.({ sender }, saved.id)).toBe(true);
      expect(mocks.revealCopy).toHaveBeenCalledWith(filePath);
      expect(await reveal?.({ sender }, saved.id)).toBe(false);
      expect(mocks.showSaveDialog).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        defaultPath: "report (1).md",
      }));
      expect(await readFile(filePath, "utf8")).toBe(request.content);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("routes hydration to the owning peer and never stats a remote path locally", async () => {
    registerApplicationIpcHandlers();
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const request = { references: ["notes.md"], thread: { backend: "codex", threadId: "thread-1" }, federationTarget };
    expect(await mocks.handlers.get(TRANSCRIPT_FILES_RESOLVE_CHANNEL)?.({}, request))
      .toEqual({ files: [{ reference: "notes.md", path: "/owner/notes.md", previewable: true }] });
    expect(mocks.resolveTranscriptFiles).toHaveBeenCalledWith(federationTarget, request);
    expect(mocks.resolveThread).not.toHaveBeenCalled();
    mocks.resolveTranscriptFiles.mockRejectedValueOnce(new Error("Peer offline"));
    expect(await mocks.handlers.get(TRANSCRIPT_FILES_RESOLVE_CHANNEL)?.({}, request)).toEqual({ files: [] });
  });

  it("resolves local references against the owner thread instead of the supplied viewer root", async () => {
    registerApplicationIpcHandlers();
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-inline-files-"));
    try {
      await writeFile(path.join(root, "notes.md"), "fixture");
      mocks.resolveThread.mockResolvedValueOnce({ projectKey: root, linkedDirectories: [] });
      expect(await mocks.handlers.get(TRANSCRIPT_FILES_RESOLVE_CHANNEL)?.({}, {
        references: ["notes.md"], projectPath: "/incorrect/viewer/root", thread: { backend: "codex", threadId: "thread-1" },
      })).toEqual({ files: [{ reference: "notes.md", path: path.join(root, "notes.md"), previewable: true }] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads local previewable files and rejects unsupported, missing, directory and oversized paths", async () => {
    registerApplicationIpcHandlers();
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-json-preview-"));
    const read = (filePath: string) => mocks.handlers.get(MARKDOWN_FILE_READ_CHANNEL)?.({}, { path: filePath });
    try {
      const filePath = path.join(root, "widget.JSON");
      const content = '{"title":"Widget","id":9007199254740993}';
      await writeFile(filePath, content);
      expect(await read(filePath)).toEqual({ path: filePath, content });
      for (const name of ["config.yml", "pyproject.toml", "events.ndjson", "rows.tsv", "build.log", "script.js", "main.ts"]) {
        await writeFile(path.join(root, name), "x");
        expect(await read(path.join(root, name))).toEqual({ path: path.join(root, name), content: "x" });
      }
      for (const name of [".env", ".env.local", "secrets.env", "server.key", "cert.pem", "archive.zip"]) {
        expect(await read(path.join(root, name))).toMatchObject({ error: "This file type cannot be previewed." });
      }
      await writeFile(path.join(root, ".env"), "SECRET=1");
      await symlink(path.join(root, ".env"), path.join(root, "notes.txt"));
      await symlink(path.join(root, ".env"), path.join(root, "sneaky.ts"));
      expect(await read(path.join(root, "notes.txt"))).toMatchObject({ error: "This file type cannot be previewed." });
      expect(await read(path.join(root, "sneaky.ts"))).toMatchObject({ error: "This file type cannot be previewed." });
      expect(await read(path.join(root, "missing.json"))).toMatchObject({ error: expect.stringContaining("does not exist") });
      const directory = path.join(root, "directory.json");
      await mkdir(directory);
      expect(await read(directory)).toMatchObject({ error: expect.stringContaining("not a file") });
      await writeFile(filePath, Buffer.alloc(2 * 1024 * 1024 + 1));
      expect(await read(filePath)).toMatchObject({ error: "File is too large to preview." });
      // A self-contained HTML export carries its media inline, so it gets more room.
      const htmlPath = path.join(root, "brief.html");
      await writeFile(htmlPath, Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
      expect(await read(htmlPath)).toMatchObject({ path: htmlPath, content: expect.any(String) });
      await writeFile(htmlPath, Buffer.alloc(24 * 1024 * 1024 + 1, "a"));
      expect(await read(htmlPath)).toMatchObject({ error: "File is too large to preview." });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marks a local HTML page as the thread's own work only inside its live thread, and never a peer's", async () => {
    registerApplicationIpcHandlers();
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-html-own-"));
    const thread = { backend: "codex", threadId: "thread-1" };
    const read = (filePath: string, extra: object = {}) =>
      mocks.handlers.get(MARKDOWN_FILE_READ_CHANNEL)?.({}, { path: filePath, thread, ...extra });
    try {
      const project = path.join(root, "project");
      await mkdir(project);
      const own = path.join(project, "review.html");
      const data = path.join(project, "rows.json");
      const outside = path.join(root, "elsewhere.html");
      for (const file of [own, data, outside]) await writeFile(file, "x");
      mocks.resolveThread.mockResolvedValue({ projectKey: project, linkedDirectories: [] });
      expect(await read(own)).toEqual({ path: own, content: "x", threadWorkspace: true });
      expect(await read(data)).toEqual({ path: data, content: "x" });
      expect(await read(outside)).toEqual({ path: outside, content: "x" });
      expect(await mocks.handlers.get(MARKDOWN_FILE_READ_CHANNEL)?.({}, { path: own })).toEqual({ path: own, content: "x" });
      mocks.resolveThread.mockResolvedValue(undefined);
      expect(await read(own)).toEqual({ path: own, content: "x" });
      expect(await read("/owner/page.html", { federationTarget: { scope: "remote", instanceId: "owner" } }))
        .toEqual({ path: "/owner/page.html", content: "<script></script>" });
    } finally {
      mocks.resolveThread.mockReset();
      mocks.resolveThread.mockResolvedValue({ projectKey: "/owner", linkedDirectories: [] });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("limits automatic visualization reads to bounded HTML owned by the thread", async () => {
    registerApplicationIpcHandlers();
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-visual-"));
    const thread = { backend: "codex", threadId: "thread-1" };
    const read = (file: string, extra = {}) =>
      mocks.handlers.get(MARKDOWN_FILE_READ_CHANNEL)?.({}, { path: file, thread, inlineVisualization: true, ...extra });
    try {
      const project = path.join(root, "project");
      await mkdir(project);
      const own = path.join(project, "chart.html");
      const outside = path.join(root, "other.html");
      const other = path.join(project, "data.json");
      const alias = path.join(project, "alias.html");
      for (const file of [own, outside, other]) await writeFile(file, "hello");
      mocks.resolveThread.mockResolvedValue({ projectKey: project, linkedDirectories: [] });
      expect(await read(own)).toEqual({ path: own, content: "hello" });
      vi.stubEnv("PWRAGENT_HOME", path.join(root, "profile"));
      try {
        const owner = { backend: "codex", threadId: thread.threadId } as const;
        await captureVisualizations({ owner, messageId: "first", turnId: "turn", text: "::visualize" + JSON.stringify({ path: own }) },
          async () => ({ source: "codex", id: thread.threadId, projectKey: project, linkedDirectories: [] } as never), {});
        await writeFile(own, "updated");
        expect(await read(own, { visualizationMessageId: "first" }))
          .toEqual({ path: own, content: "hello", visualizationSource: "saved" });
        expect(await read(own, { visualizationMessageId: "second" }))
          .toEqual({ path: own, content: "updated", visualizationSource: "current" });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(await read(own, { thread: undefined })).toEqual({ path: own, error: expect.any(String) });
      for (const file of [outside, other]) {
        expect(await read(file)).toEqual({ path: file, error: expect.any(String) });
        if (process.platform !== "win32") {
          await symlink(file, alias);
          expect(await read(alias)).toEqual({ path: alias, error: expect.any(String) });
          await rm(alias);
        }
      }
      await writeFile(own, "a".repeat(1024 * 1024 + 1));
      expect(await read(own)).toEqual({ path: own, error: expect.any(String) });
      const federationTarget = { scope: "remote", instanceId: "owner" };
      expect(await read("/owner/page.html", { federationTarget }))
        .toEqual({ path: "/owner/page.html", content: "<script></script>" });
    } finally {
      mocks.resolveThread.mockResolvedValue({ projectKey: "/owner", linkedDirectories: [] });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("opens applications on the selected federation peer", async () => {
    const { APPLICATION_OPEN_CHANNEL } = await import("../../shared/ipc");
    registerApplicationIpcHandlers();

    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const response = await mocks.handlers.get(APPLICATION_OPEN_CHANNEL)?.({}, {
      applicationId: "terminal",
      federationTarget,
      kind: "terminal",
      targetPath: "/remote/repo",
    } satisfies OpenDesktopApplicationRequest);

    expect(mocks.remoteBackendForTarget).toHaveBeenCalledWith(federationTarget);
    expect(mocks.openApplication).toHaveBeenCalledWith({
      applicationId: "terminal",
      kind: "terminal",
      targetPath: "/remote/repo",
    });
    expect(mocks.openDesktopApplication).not.toHaveBeenCalled();
    expect(response).toEqual({ opened: true });
  });

  it("checks the folder on the peer even if it exists on the viewer", async () => {
    registerApplicationIpcHandlers();
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const targetPath = os.tmpdir();
    expect(await mocks.handlers.get(APPLICATION_WORKSPACE_EXISTS_CHANNEL)?.({}, { federationTarget, targetPath })).toBe(false);
    expect(mocks.remoteBackendForTarget).toHaveBeenCalledWith(federationTarget);
    expect(mocks.remoteBackend.applicationWorkspaceExists).toHaveBeenCalledExactlyOnceWith(targetPath);
  });

  it("reads application candidates from the selected federation peer", async () => {
    const { APPLICATIONS_READ_CHANNEL } = await import("../../shared/ipc");
    registerApplicationIpcHandlers();

    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const response = await mocks.handlers.get(APPLICATIONS_READ_CHANNEL)?.({}, {
      federationTarget,
    } satisfies ReadDesktopApplicationsRequest);

    expect(mocks.remoteBackendForTarget).toHaveBeenCalledWith(federationTarget);
    expect(mocks.readApplications).toHaveBeenCalledTimes(1);
    expect(mocks.discoverDesktopApplications).not.toHaveBeenCalled();
    expect(response).toEqual({ applications: remoteApplications });
  });

  it("suppresses remote applications:read and applications:workspace-exists when the peer lacks SCOPE_PEER_ADMIN", async () => {
    const { APPLICATIONS_READ_CHANNEL } = await import("../../shared/ipc");
    registerApplicationIpcHandlers();
    mocks.canAccessRemoteApplications.mockReturnValue(false);
    const federationTarget = { scope: "remote" as const, instanceId: "normal-full-peer" };

    const readResponse = await mocks.handlers.get(APPLICATIONS_READ_CHANNEL)?.({}, {
      federationTarget,
    } satisfies ReadDesktopApplicationsRequest);
    const existsResponse = await mocks.handlers.get(APPLICATION_WORKSPACE_EXISTS_CHANNEL)?.({}, {
      federationTarget,
      targetPath: "/remote/repo",
    });

    expect(mocks.canAccessRemoteApplications).toHaveBeenCalledWith(federationTarget);
    expect(mocks.remoteBackendForTarget).not.toHaveBeenCalled();
    expect(mocks.readApplications).not.toHaveBeenCalled();
    expect(mocks.remoteBackend.applicationWorkspaceExists).not.toHaveBeenCalled();
    expect(readResponse).toMatchObject({
      applications: { editors: [], terminals: [] },
    });
    expect(existsResponse).toBe(false);
  });

  it("degrades cleanly without IPC rejection when a routed peer returns ERR_SCOPE_DENIED", async () => {
    const { APPLICATIONS_READ_CHANNEL } = await import("../../shared/ipc");
    registerApplicationIpcHandlers();
    const denied = Object.assign(new Error("PWF3 request failed (514)"), {
      code: WireErrorCode.ERR_SCOPE_DENIED,
    });
    const unsupported = Object.assign(new Error("PWF3 request failed (512)"), {
      code: WireErrorCode.ERR_PROFILE_UNSUPPORTED,
    });
    mocks.readApplications.mockRejectedValueOnce(denied);
    mocks.remoteBackend.applicationWorkspaceExists.mockRejectedValueOnce(denied);
    const federationTarget = { scope: "remote" as const, instanceId: "routed-peer" };

    await expect(mocks.handlers.get(APPLICATIONS_READ_CHANNEL)?.({}, {
      federationTarget,
    } satisfies ReadDesktopApplicationsRequest)).resolves.toMatchObject({
      applications: { editors: [], terminals: [] },
    });
    expect(mocks.noteRemoteApplicationsScopeDenied).toHaveBeenCalledWith(federationTarget);
    await expect(mocks.handlers.get(APPLICATION_WORKSPACE_EXISTS_CHANNEL)?.({}, {
      federationTarget,
      targetPath: "/remote/repo",
    })).resolves.toBe(false);
    expect(mocks.noteRemoteApplicationsScopeDenied).toHaveBeenCalledTimes(2);

    mocks.readApplications.mockRejectedValueOnce(unsupported);
    mocks.remoteBackend.applicationWorkspaceExists.mockRejectedValueOnce(unsupported);
    await expect(mocks.handlers.get(APPLICATIONS_READ_CHANNEL)?.({}, {
      federationTarget,
    } satisfies ReadDesktopApplicationsRequest)).resolves.toMatchObject({
      applications: { editors: [], terminals: [] },
    });
    await expect(mocks.handlers.get(APPLICATION_WORKSPACE_EXISTS_CHANNEL)?.({}, {
      federationTarget,
      targetPath: "/remote/repo",
    })).resolves.toBe(false);
    expect(mocks.noteRemoteApplicationsScopeDenied).toHaveBeenCalledTimes(4);

    mocks.readApplications.mockRejectedValueOnce(new Error("Peer disconnected"));
    await expect(mocks.handlers.get(APPLICATIONS_READ_CHANNEL)?.({}, {
      federationTarget,
    } satisfies ReadDesktopApplicationsRequest)).rejects.toThrow("Peer disconnected");
  });

  it("opens the thread-scoped tool-output incident explorer", async () => {
    const { TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL } = await import(
      "../../shared/ipc"
    );
    registerApplicationIpcHandlers();

    const response = await mocks.handlers.get(
      TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL,
    )?.({ sender: "sender" }, {
      backend: "codex",
      threadId: "thread-1",
      title: "Noisy work",
    });

    expect(mocks.showToolOutputIncidentExplorerWindow).toHaveBeenCalledWith(
      {
        backend: "codex",
        threadId: "thread-1",
        title: "Noisy work",
      },
      { sourceWindow: undefined },
    );
    expect(response).toEqual({ opened: true });
  });

  it("routes incident-explorer thread navigation through its owner", async () => {
    const { TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL } = await import(
      "../../shared/ipc"
    );
    registerApplicationIpcHandlers();
    const sender = { id: 42 };
    const request = { backend: "codex" as const, threadId: "thread-1" };

    await mocks.handlers.get(
      TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL,
    )?.({ sender }, request);

    expect(mocks.showThreadFromToolOutputIncidentExplorer)
      .toHaveBeenCalledWith(sender, request);
  });
});
