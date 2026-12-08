import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { resetCachedActiveProfileNameForTests } from "../profile";
import { readImageFileDimensions } from "../image-dimensions";
import { readHtmlPreviewAssets } from "../html-preview-assets";
import { resolveTranscriptFiles } from "../transcript-files";
import { FederationFilePullReader } from "../federation/federation-file-pull";
import { readRetainedTranscriptPdf, renderRetainedTranscriptPdfCover } from "../pdf/transcript-pdf-cover";
import { readRetainedTranscriptAudio } from "../app-server/transcript-audio";

const execFileAsync = promisify(execFile);

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);
const VALID_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');

const ipcMocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  return {
    handlers,
    protocolHandle: vi.fn(),
    protocolRegister: vi.fn(),
    resolveThread: vi.fn<(...args: unknown[]) => Promise<AppServerThreadSummary | undefined>>(async () => undefined),
    listThreads: vi.fn<(...args: unknown[]) => Promise<AppServerThreadSummary[]>>(async () => []),
  };
});

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      ipcMocks.handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcMocks.handlers.delete(channel);
    }),
  },
  protocol: {
    handle: ipcMocks.protocolHandle,
    registerSchemesAsPrivileged: ipcMocks.protocolRegister,
  },
  shell: {
    openPath: vi.fn(async () => ""),
    showItemInFolder: vi.fn(),
  },
}));

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    remoteBackend: vi.fn(),
    resolveTranscriptFiles: vi.fn(),
    pullMarkdownFile: vi.fn(),
  }),
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    resolveThread: ipcMocks.resolveThread,
    listThreads: ipcMocks.listThreads,
  }),
}));

vi.mock("../shell/markdown-files-window", () => ({
  readMarkdownFileViewerSnapshot: vi.fn(),
  showMarkdownFileViewerWindow: vi.fn(),
}));

vi.mock("../shell/subagent-transcript-window", () => ({
  showSubAgentTranscriptWindow: vi.fn(),
}));

vi.mock("../shell/tool-output-incident-explorer-window", () => ({
  showThreadFromToolOutputIncidentExplorer: vi.fn(),
  showToolOutputIncidentExplorerWindow: vi.fn(),
}));

vi.mock("../settings/application-discovery", () => ({
  discoverDesktopApplications: vi.fn(async () => ({})),
  openDesktopApplication: vi.fn(async () => ({ opened: true })),
  withApplicationIcons: vi.fn(async (value: unknown) => value),
}));

function toImageProtocolUrl(filePath: string): string {
  return `pwragent-image://file/${encodeURIComponent(pathToFileURL(filePath).toString())}`;
}

async function createFifoIfSupported(fifoPath: string): Promise<boolean> {
  if (process.platform === "win32") {
    return false;
  }
  try {
    await execFileAsync("mkfifo", [fifoPath]);
    return true;
  } catch {
    return false;
  }
}

describe("host path hardening across transcript images, file resolution, previews, and federation pull", () => {
  let root: string;
  let pwragentHome: string;
  let homeDir: string;
  let worktreeDir: string;

  beforeEach(async () => {
    resetCachedActiveProfileNameForTests();
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-host-hardening-")));
    pwragentHome = path.join(root, "pwragent-home");
    homeDir = path.join(root, "home");
    worktreeDir = path.join(pwragentHome, "worktrees", "wt-1", "repo");
    await mkdir(path.join(pwragentHome, "profiles", "dev", "state", "diagnostics"), { recursive: true });
    await mkdir(path.join(pwragentHome, "profiles", "dev", "state", "thread-images", "codex", "t1"), { recursive: true });
    await mkdir(path.join(pwragentHome, "profiles", "dev", "state", "thread-assets", "codex", "t1", "a".repeat(64)), { recursive: true });
    await mkdir(worktreeDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    vi.stubEnv("PWRAGENT_HOME", pwragentHome);
    vi.stubEnv("PWRAGENT_PROFILE", "dev");
    ipcMocks.handlers.clear();
    ipcMocks.protocolHandle.mockReset();
    ipcMocks.resolveThread.mockReset();
    ipcMocks.resolveThread.mockResolvedValue(undefined);
    ipcMocks.listThreads.mockReset();
    ipcMocks.listThreads.mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("tightens ~/.pwragent/profiles image roots and rejects disguised or symlinked non-image files", async () => {
    const {
      installTranscriptImageProtocol,
      materializeTranscriptImageUrlsForRenderer,
      readTranscriptImageForRenderer,
      resolveTranscriptImageProtocolRequest,
    } = await import("../shell/transcript-image-protocol");

    const options = {
      env: { PWRAGENT_HOME: pwragentHome } as NodeJS.ProcessEnv,
      homeDir,
    };

    // Valid image inside designated profile asset subdir is allowed.
    const validProfileImage = path.join(pwragentHome, "profiles", "dev", "state", "thread-images", "codex", "t1", "ok.png");
    await writeFile(validProfileImage, VALID_PNG);
    expect(await resolveTranscriptImageProtocolRequest(toImageProtocolUrl(validProfileImage), options)).toEqual({
      ok: true,
      path: validProfileImage,
      mimeType: "image/png",
    });

    // Images placed directly in profiles/<name>/ or in non-asset state subdirs (e.g. diagnostics) are rejected.
    const profileRootPng = path.join(pwragentHome, "profiles", "dev", "leak.png");
    const diagnosticsPng = path.join(pwragentHome, "profiles", "dev", "state", "diagnostics", "trace.png");
    await writeFile(profileRootPng, VALID_PNG);
    await writeFile(diagnosticsPng, VALID_PNG);
    expect(await resolveTranscriptImageProtocolRequest(toImageProtocolUrl(profileRootPng), options)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await resolveTranscriptImageProtocolRequest(toImageProtocolUrl(diagnosticsPng), options)).toMatchObject({
      ok: false,
      status: 403,
    });

    // Disguised non-image files (SQLite DB / text) with .png or .svg extension are rejected.
    const fakePng = path.join(worktreeDir, "disguised.png");
    const fakeSvg = path.join(worktreeDir, "disguised.svg");
    const secretDb = path.join(pwragentHome, "profiles", "dev", "state", "state.db");
    const symlinkToDb = path.join(worktreeDir, "linked-db.png");
    const symlinkToEnv = path.join(worktreeDir, "linked-env.svg");
    await writeFile(fakePng, "SQLite format 3\0secret-bytes");
    await writeFile(fakeSvg, "SQLite format 3\0not-svg");
    await writeFile(secretDb, "SQLite format 3\0real-db");
    await writeFile(path.join(worktreeDir, ".env"), "API_KEY=secret\n");
    await symlink(secretDb, symlinkToDb);
    await symlink(path.join(worktreeDir, ".env"), symlinkToEnv);

    for (const bad of [fakePng, fakeSvg, symlinkToDb, symlinkToEnv]) {
      const res = await resolveTranscriptImageProtocolRequest(toImageProtocolUrl(bad), {
        ...options,
        additionalAllowedRoots: [worktreeDir],
      });
      expect(res.ok, bad).toBe(false);
      await expect(
        readTranscriptImageForRenderer(toImageProtocolUrl(bad), {
          ...options,
          additionalAllowedRoots: [worktreeDir],
        }),
      ).rejects.toThrow();
    }

    // Markdown materialization skips disguised files, symlinks to secrets, and UNC/protocol-relative URLs,
    // while allowing legitimate images inside directories whose names start with `..` (e.g. `..assets`).
    const dotdotAssetsDir = path.join(worktreeDir, "..assets");
    await mkdir(dotdotAssetsDir, { recursive: true });
    const validWorktreePng = path.join(worktreeDir, "real.png");
    const validWorktreeSvg = path.join(worktreeDir, "real.svg");
    const validDotDotPng = path.join(dotdotAssetsDir, "nested.png");
    await writeFile(validWorktreePng, VALID_PNG);
    await writeFile(validWorktreeSvg, VALID_SVG);
    await writeFile(validDotDotPng, VALID_PNG);

    const text = [
      `![fake-png](${fakePng})`,
      `![fake-svg](${fakeSvg})`,
      `![db-link](${symlinkToDb})`,
      `![env-link](${symlinkToEnv})`,
      `![unc](//evil.example/share/shot.png)`,
      `![encoded-unc](/%2fevil.example/share/shot.png)`,
      `![file-unc](file://evil.example/share/shot.png)`,
      `![dev](/dev/fd/0.png)`,
      `![real-png](${validWorktreePng})`,
      `![real-svg](${validWorktreeSvg})`,
      `![dotdot-png](${validDotDotPng})`,
    ].join("\n");

    const materialized = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        threadId: "hardening-thread",
        fetchedAt: 1,
        replay: {
          entries: [{ type: "message", id: "m1", role: "assistant", text }],
          messages: [{ id: "m1", role: "assistant", text }],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      {
        resolveRoot: () => path.join(pwragentHome, "profiles", "dev", "state", "thread-images", "codex", "hardening-thread"),
        retainLocalImage: async () => undefined,
      },
      { approvedLocalImageRoots: [worktreeDir] },
    );

    const images = (materialized.replay.messages[0]?.parts ?? []).filter((part) => part.type === "image");
    expect(images.map((img) => img.sourceUrl)).toEqual([
      pathToFileURL(validWorktreePng).toString(),
      pathToFileURL(validWorktreeSvg).toString(),
      pathToFileURL(validDotDotPng).toString(),
    ]);

    // Protocol handler rejects disguised images too.
    installTranscriptImageProtocol();
    const handler = ipcMocks.protocolHandle.mock.calls[0]?.[1] as (req: { url: string }) => Promise<Response>;
    const blocked = await handler({ url: toImageProtocolUrl(profileRootPng) });
    expect(blocked.status).toBe(403);

    // Valid >4 KiB SVG whose opening `<svg ...>` tag closes past SVG_HEADER_PROBE_BYTES (4096)
    // must pass both prefix probing and full materialization.
    const longOpeningSvg = path.join(worktreeDir, "long-header.svg");
    const longComment = `<!-- ${"x".repeat(3950)} -->\n`;
    const longSvgAttrs = ` data-pad="${"a".repeat(300)}"`;
    await writeFile(
      longOpeningSvg,
      `${longComment}<svg xmlns="http://www.w3.org/2000/svg"${longSvgAttrs} viewBox="0 0 1 1"><rect width="1" height="1"/></svg>`,
    );
    expect(
      await resolveTranscriptImageProtocolRequest(toImageProtocolUrl(longOpeningSvg), {
        ...options,
        additionalAllowedRoots: [worktreeDir],
      }),
    ).toEqual({
      ok: true,
      path: longOpeningSvg,
      mimeType: "image/svg+xml",
    });

    // Pre-FS guard rejects non-existent dangerous paths with 403 (not 404 ENOENT),
    // proving they are blocked before `realpath`/`stat` touches the OS.
    for (const nonexistentDangerous of [
      path.join(pwragentHome, "profiles", "dev", "state", "diagnostics", "nonexistent.png"),
      ...(process.platform !== "win32" ? ["/dev/fd/999999.png", "/proc/999999/environ.png"] : []),
    ]) {
      expect(
        await resolveTranscriptImageProtocolRequest(toImageProtocolUrl(nonexistentDangerous), options),
        nonexistentDangerous,
      ).toMatchObject({ ok: false, status: 403 });
    }
  });

  it("blocks PwrAgent internal state/config/secrets and virtual paths in resolveTranscriptFiles, federation file pull, local preview, and HTML preview", async () => {
    const configToml = path.join(pwragentHome, "profiles", "dev", "config.toml");
    const profilesToml = path.join(pwragentHome, "profiles.toml");
    const stateDb = path.join(pwragentHome, "profiles", "dev", "state", "state.db");
    const brokerJson = path.join(pwragentHome, "profiles", "dev", "state", "mcp-connection-broker.json");
    const secretKey = path.join(pwragentHome, "profiles", "dev", "state", "headless-secret.key");
    const internalHtml = path.join(pwragentHome, "profiles", "dev", "state", "diagnostics", "report.html");
    const worktreeNotes = path.join(worktreeDir, "notes.md");
    const repoFactoryMd = path.join(worktreeDir, ".pwragent", "FACTORY.md");
    const repoWorkflowMd = path.join(worktreeDir, ".pwragent", "workflows", "release.md");
    const symlinkToConfig = path.join(worktreeDir, "escaped-config.toml");
    const symlinkToDevNull = path.join(worktreeDir, "dev-null.md");

    await mkdir(path.dirname(repoWorkflowMd), { recursive: true });
    await writeFile(configToml, "[general]\n");
    await writeFile(profilesToml, "default_profile = \"dev\"\n");
    await writeFile(stateDb, "SQLite format 3\0");
    await writeFile(brokerJson, '{"token":"secret"}');
    await writeFile(secretKey, "secret-key");
    await writeFile(internalHtml, "<h1>internal</h1>");
    await writeFile(worktreeNotes, "# Worktree notes\n");
    await writeFile(repoFactoryMd, "# Factory policy\n");
    await writeFile(repoWorkflowMd, "# Release workflow\n");
    await symlink(configToml, symlinkToConfig);
    if (process.platform !== "win32") {
      await symlink("/dev/null", symlinkToDevNull);
    }

    // 1. resolveTranscriptFiles: blocks internal paths & symlinks & virtual paths,
    // allows ~/.pwragent/worktrees/... including repo-local .pwragent/FACTORY.md and workflows.
    const resolved = await resolveTranscriptFiles(
      {
        references: [
          configToml,
          profilesToml,
          stateDb,
          brokerJson,
          secretKey,
          symlinkToConfig,
          ...(process.platform !== "win32" ? ["/dev/null", symlinkToDevNull] : []),
          "//evil.example/share/notes.md",
          worktreeNotes,
          repoFactoryMd,
          repoWorkflowMd,
        ],
      },
      [worktreeDir],
    );
    expect(resolved.files.map((file) => file.path)).toEqual([worktreeNotes, repoFactoryMd, repoWorkflowMd]);

    // 2. FederationFilePullReader: blocks internal paths & symlinks even with filePullOutsideThreadDirectories = true.
    const thread = {
      id: "t1",
      source: "codex",
      projectKey: worktreeDir,
      linkedDirectories: [],
    } as unknown as AppServerThreadSummary;
    const reader = new FederationFilePullReader({
      permissions: () => ({ filePull: true, filePullOutsideThreadDirectories: true }),
      resolveThread: async () => thread,
    });
    for (const blocked of [
      configToml,
      profilesToml,
      brokerJson,
      symlinkToConfig,
      "//evil.example/share/notes.md",
      ...(process.platform !== "win32" ? ["/dev/null", symlinkToDevNull] : []),
    ]) {
      await expect(
        reader.readMarkdown({ path: blocked, thread: { backend: "codex", threadId: "t1" } }),
        blocked,
      ).rejects.toThrow();
    }
    expect(await reader.readMarkdown({ path: worktreeNotes, thread: { backend: "codex", threadId: "t1" } })).toEqual({
      path: worktreeNotes,
      content: "# Worktree notes\n",
    });
    expect(await reader.readMarkdown({ path: repoFactoryMd, thread: { backend: "codex", threadId: "t1" } })).toEqual({
      path: repoFactoryMd,
      content: "# Factory policy\n",
    });

    // 3. applications.ts readMarkdownFile: blocks internal paths & symlinks, allows ~/.pwragent/worktrees/...
    // and repo-local .pwragent/FACTORY.md + workflows.
    const { registerApplicationIpcHandlers } = await import("../shell/ipc/applications");
    const { HTML_PREVIEW_ASSETS_READ_CHANNEL, MARKDOWN_FILE_READ_CHANNEL } = await import("../../shared/ipc");
    registerApplicationIpcHandlers();
    const readPreview = (filePath: string, threadRef?: { backend: "codex"; threadId: string }) =>
      ipcMocks.handlers.get(MARKDOWN_FILE_READ_CHANNEL)?.({}, { path: filePath, ...(threadRef ? { thread: threadRef } : {}) }) as Promise<{
        content?: string;
        error?: string;
      }>;
    for (const blocked of [configToml, profilesToml, brokerJson, symlinkToConfig, "//evil.example/share/notes.md"]) {
      const response = await readPreview(blocked);
      expect(response.content, blocked).toBeUndefined();
      expect(response.error, blocked).toBeTruthy();
    }
    expect(await readPreview(worktreeNotes)).toEqual({
      path: worktreeNotes,
      content: "# Worktree notes\n",
    });
    expect(await readPreview(repoFactoryMd)).toEqual({
      path: repoFactoryMd,
      content: "# Factory policy\n",
    });

    // Archived thread approval for WSL/UNC paths in both readMarkdownFile and HTML_PREVIEW_ASSETS_READ_CHANNEL:
    // without thread roots the pre-FS guard rejects immediately ("This file type cannot be previewed." /
    // "This file is not an HTML page."); with an archived thread root on that distro the pre-FS guard
    // approves the path and proceeds to `realpath` ("Path does not exist: ...").
    const archivedWslRoot = "//wsl.localhost/Ubuntu/home/dev/repo";
    const archivedWslHtml = "//wsl.localhost/Ubuntu/home/dev/repo/index.html";
    const archivedThread = {
      id: "archived-wsl",
      source: "codex",
      projectKey: archivedWslRoot,
      linkedDirectories: [],
    } as unknown as AppServerThreadSummary;
    ipcMocks.resolveThread.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    ipcMocks.listThreads.mockResolvedValue([archivedThread]);

    const unapprovedHtmlAssets = (await ipcMocks.handlers.get(HTML_PREVIEW_ASSETS_READ_CHANNEL)?.(
      {},
      { path: archivedWslHtml, refs: ["style.css"] },
    )) as { error?: string };
    expect(unapprovedHtmlAssets.error).toBe("This file is not an HTML page.");

    const approvedArchivedMd = await readPreview(archivedWslHtml, { backend: "codex", threadId: "archived-wsl" });
    expect(approvedArchivedMd.error).toBe(`Path does not exist: ${archivedWslHtml}`);

    const approvedArchivedAssets = (await ipcMocks.handlers.get(HTML_PREVIEW_ASSETS_READ_CHANNEL)?.(
      {},
      { path: archivedWslHtml, refs: ["style.css"], thread: { backend: "codex", threadId: "archived-wsl" } },
    )) as { error?: string };
    expect(approvedArchivedAssets.error).toBe(`Path does not exist: ${archivedWslHtml}`);

    // 4. html-preview-assets.ts: refuses internal HTML pages.
    expect(await readHtmlPreviewAssets({ path: internalHtml, refs: [] })).toMatchObject({
      assets: [],
      error: "This file is not an HTML page.",
    });

    // 5. Retained PDF and audio readers reject UNC / virtual paths before touching OS.
    await expect(readRetainedTranscriptPdf({ path: "//evil.example/share/a.pdf" })).rejects.toThrow();
    await expect(renderRetainedTranscriptPdfCover({ path: "/dev/fd/3" })).rejects.toThrow();
    await expect(readRetainedTranscriptAudio({ path: "//evil.example/share/a.wav" })).rejects.toThrow();
  });

  it("refuses POSIX FIFOs (named pipes) promptly without hanging across image, preview, HTML asset, and dimension readers", async () => {
    const fifoPng = path.join(worktreeDir, "pipe.png");
    const fifoMd = path.join(worktreeDir, "pipe.md");
    const fifoCss = path.join(worktreeDir, "pipe.css");
    if (!(await createFifoIfSupported(fifoPng))) {
      return;
    }
    await createFifoIfSupported(fifoMd);
    await createFifoIfSupported(fifoCss);

    const htmlPage = path.join(worktreeDir, "index.html");
    await writeFile(htmlPage, '<link rel="stylesheet" href="pipe.css">');

    const { resolveTranscriptImageProtocolRequest } = await import("../shell/transcript-image-protocol");
    const imageRes = await resolveTranscriptImageProtocolRequest(toImageProtocolUrl(fifoPng), {
      additionalAllowedRoots: [worktreeDir],
      env: { PWRAGENT_HOME: pwragentHome } as NodeJS.ProcessEnv,
      homeDir,
    });
    expect(imageRes.ok).toBe(false);

    await expect(readImageFileDimensions(fifoPng)).rejects.toThrow();

    const { registerApplicationIpcHandlers } = await import("../shell/ipc/applications");
    const { MARKDOWN_FILE_READ_CHANNEL } = await import("../../shared/ipc");
    registerApplicationIpcHandlers();
    const mdRes = (await ipcMocks.handlers.get(MARKDOWN_FILE_READ_CHANNEL)?.({}, { path: fifoMd })) as {
      content?: string;
      error?: string;
    };
    expect(mdRes.content).toBeUndefined();
    expect(mdRes.error).toContain("not a file");

    const htmlRes = await readHtmlPreviewAssets({ path: htmlPage, refs: ["pipe.css"] });
    expect(htmlRes.assets).toEqual([]);
    expect(htmlRes.skipped).toEqual([{ ref: "pipe.css", reason: "missing" }]);

    const thread = {
      id: "t1",
      source: "codex",
      projectKey: worktreeDir,
      linkedDirectories: [],
    } as unknown as AppServerThreadSummary;
    const pullReader = new FederationFilePullReader({
      permissions: () => ({ filePull: true, filePullOutsideThreadDirectories: false }),
      resolveThread: async () => thread,
    });
    await expect(
      pullReader.readMarkdown({ path: fifoMd, thread: { backend: "codex", threadId: "t1" } }),
    ).rejects.toThrow("regular file");
  });
});
