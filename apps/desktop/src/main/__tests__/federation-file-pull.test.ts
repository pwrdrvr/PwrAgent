import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { FederationFilePullReader, FILE_PULL_MAX_BYTES, FILE_PULL_MARKDOWN_METHOD, resolveFilePullThread } from "../federation/federation-file-pull";

import { captureVisualizations } from "../visualization-snapshots";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";

describe("Federation file pull", () => {
  let root: string;
  let directory: string;
  let reader: FederationFilePullReader;
  let permissions: { filePull: boolean; filePullOutsideThreadDirectories: boolean };
  let thread: AppServerThreadSummary | undefined;
  const identity = { backend: "codex", threadId: "owner-thread" };
  const resolveThread = vi.fn(async () => thread);
  const pull = (filePath: string) => reader.readMarkdown({ path: filePath, thread: identity });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-file-pull-")));
    directory = path.join(root, "project");
    await mkdir(directory);
    await writeFile(path.join(directory, "report.md"), "# Owner report\n");
    permissions = { filePull: true, filePullOutsideThreadDirectories: false };
    thread = { id: "owner-thread", source: "codex", linkedDirectories: [], projectKey: directory } as unknown as AppServerThreadSummary;
    resolveThread.mockReset();
    resolveThread.mockImplementation(async () => thread);
    reader = new FederationFilePullReader({ permissions: () => permissions, resolveThread });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("replays the first completed bytes by message after cleanup and rechecks current permission", async () => {
    vi.stubEnv("PWRAGENT_HOME", path.join(root, "profile"));
    try {
      const chart = path.join(directory, "same.html");
      const query = (id: string) => ({
        thread: identity, visualizationPath: chart, visualizationMessageId: id, visualizationTurnId: "turn",
      });
      for (const [messageId, version] of [["a", "first"], ["b", "second"], ["a", "replayed"]] as const) {
        await writeFile(chart, version);
        await captureVisualizations({
          owner: { backend: "codex", threadId: identity.threadId }, messageId, turnId: "turn",
          text: "::visualize" + JSON.stringify({ path: chart }),
        }, resolveThread, {});
      }
      await expect(reader.readMarkdown(query("a"))).resolves.toMatchObject({ content: "first" });
      await rm(directory, { recursive: true });
      const fresh = new FederationFilePullReader({ permissions: () => permissions, resolveThread });
      await expect(fresh.readMarkdown(query("b"))).resolves.toMatchObject({ content: "second" });
      await expect(fresh.readMarkdown(query("c"))).rejects.toThrow();
      await expect(fresh.readMarkdown({ ...query("a"), visualizationTurnId: "other" })).rejects.toThrow();
      permissions.filePull = false;
      await expect(fresh.readMarkdown(query("a"))).rejects.toThrow(/disabled/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("limits visualization pulls to thread-owned HTML even with wider file access", async () => {
    permissions.filePullOutsideThreadDirectories = true;
    const read = (visualizationPath: string) => reader.readMarkdown({ visualizationPath, thread: identity });
    const chart = path.join(directory, "chart.html");
    const alias = path.join(directory, "alias.html");
    const outside = path.join(root, "other.html");
    await writeFile(chart, "<p>chart</p>");
    await writeFile(outside, "other");
    await symlink(path.join(directory, "report.md"), alias);
    await expect(read(chart)).resolves.toMatchObject({ content: "<p>chart</p>" });
    await expect(read(alias)).rejects.toThrow(/HTML/);
    await expect(read(outside)).rejects.toThrow(/outside/);
    await writeFile(chart, Buffer.alloc(1024 * 1024 + 1));
    await expect(read(chart)).rejects.toThrow(/1 MiB/);
    await expect(pull(chart)).resolves.toHaveProperty("content");
    permissions.filePull = false;
    await expect(read(chart)).rejects.toThrow(/disabled/);
  });

  it("reads an owner-resolved thread file without writing a copy", async () => {
    expect(await pull(path.join(directory, "report.md"))).toEqual({ path: path.join(directory, "report.md"), content: "# Owner report\n" });
    expect(resolveThread).toHaveBeenCalledWith("codex", "owner-thread");
  });

  it("hydrates inline files using the owner thread root and ignores viewer-supplied roots", async () => {
    await writeFile(path.join(directory, "code.ts"), "fixture");
    await writeFile(path.join(directory, ".env.local"), "SECRET=fixture");
    const outside = path.join(root, "outside.md");
    await writeFile(outside, "outside");
    await symlink(outside, path.join(directory, "escape.md"));
    const request = { references: ["report.md:7", "code.ts", ".env.local", "missing.md", "../outside.md", "escape.md"], thread: identity, projectPath: root };
    expect(await reader.resolveTranscript(request)).toEqual({ files: [
      { reference: "report.md:7", path: path.join(directory, "report.md"), line: 7, previewable: true },
      { reference: "code.ts", path: path.join(directory, "code.ts"), previewable: true },
      { reference: ".env.local", path: path.join(directory, ".env.local"), previewable: false },
    ] });
    permissions.filePull = false;
    await expect(reader.resolveTranscript(request)).rejects.toThrow("disabled");
    permissions.filePull = true;
    thread = undefined;
    await expect(reader.resolveTranscript(request)).rejects.toThrow("not found");
    await expect(reader.resolveTranscript({ references: ["report.md"] })).rejects.toThrow("owning thread");
  });

  it("queues hydration behind active previews without exceeding the shared owner limit", async () => {
    let resume: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    resolveThread.mockImplementation(async () => {
      await gate;
      return thread;
    });
    const previews = Promise.all(Array.from({ length: 4 }, () => pull(path.join(directory, "report.md"))));
    expect(resolveThread).toHaveBeenCalledTimes(4);
    const hydration = reader.resolveTranscript({ references: ["report.md"], thread: identity });
    await Promise.resolve();
    expect(resolveThread).toHaveBeenCalledTimes(4);
    resume();
    await previews;
    expect(await hydration).toEqual({ files: [
      { reference: "report.md", path: path.join(directory, "report.md"), previewable: true },
    ] });
    expect(resolveThread).toHaveBeenCalledTimes(5);
  });

  it("releases failed slots and drains queued hydration in arrival order", async () => {
    let resume: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const started: string[] = [];
    resolveThread.mockImplementation(async (_backend?: string, threadId?: string) => {
      started.push(threadId ?? "");
      await gate;
      if (threadId === "message-0") throw new Error("Owner lookup failed");
      return thread;
    });
    const results = Promise.allSettled(Array.from({ length: 12 }, (_, index) => reader.resolveTranscript({
      references: ["report.md"], thread: { ...identity, threadId: `message-${index}` },
    })));
    await vi.waitFor(() => expect(started).toHaveLength(4));
    expect(started).toEqual(["message-0", "message-1", "message-2", "message-3"]);
    resume();
    const settled = await results;
    expect(settled[0]).toMatchObject({ status: "rejected", reason: new Error("Owner lookup failed") });
    expect(settled.slice(1).every((result) => result.status === "fulfilled" && result.value.files.length === 1)).toBe(true);
    expect(started).toEqual(Array.from({ length: 12 }, (_, index) => `message-${index}`));
  });

  it("checks current permissions when a queued resolution acquires its slot", async () => {
    let resume: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    resolveThread.mockImplementation(async () => { await gate; return thread; });
    const active = Promise.allSettled(Array.from({ length: 4 }, () => reader.resolveTranscript({ references: ["report.md"], thread: identity })));
    await vi.waitFor(() => expect(resolveThread).toHaveBeenCalledTimes(4));
    const queued = reader.resolveTranscript({ references: ["report.md"], thread: identity });
    const rejected = expect(queued).rejects.toThrow("File pull is disabled");
    permissions.filePull = false;
    resume();
    await active;
    await rejected;
    expect(resolveThread).toHaveBeenCalledTimes(4);
  });

  it("previews JSON with the same owner permission and size checks", async () => {
    const filePath = path.join(directory, "widget.JSON");
    const content = '{"title":"Owner widget"}';
    await writeFile(filePath, content);
    expect(await pull(filePath)).toEqual({ path: filePath, content });
    const outside = path.join(root, "outside.json");
    await writeFile(outside, content);
    await expect(pull(outside)).rejects.toThrow("outside the thread");
    await writeFile(filePath, Buffer.alloc(FILE_PULL_MAX_BYTES + 1));
    await expect(pull(filePath)).rejects.toThrow("too large");
    permissions.filePull = false;
    await expect(pull(filePath)).rejects.toThrow("File pull is disabled");
  });

  it.each(["config.yaml", "pyproject.toml", "events.jsonl", "rows.csv", "build.log"])("previews %s inside the thread directories only", async (name) => {
    const filePath = path.join(directory, name);
    await writeFile(filePath, "owner contents");
    expect(await pull(filePath)).toEqual({ path: filePath, content: "owner contents" });
    const outside = path.join(root, name);
    await writeFile(outside, "outside contents");
    await expect(pull(outside)).rejects.toThrow("outside the thread");
  });

  it("continues authorized previews after the owning thread is archived", async () => {
    const registry = {
      resolveThread: vi.fn(async () => thread),
      listThreads: vi.fn(async () => [thread!]),
    };
    reader = new FederationFilePullReader({
      permissions: () => permissions,
      resolveThread: (backend, threadId) => resolveFilePullThread(registry, backend, threadId),
    });
    const filePath = path.join(directory, "report.md");
    expect((await pull(filePath)).content).toContain("Owner report");
    expect(registry.resolveThread).toHaveBeenCalledWith(identity);
    expect(registry.listThreads).not.toHaveBeenCalled();

    thread!.archivedAt = Date.now();
    registry.resolveThread.mockResolvedValue(undefined);
    expect((await pull(filePath)).content).toContain("Owner report");
    expect(registry.listThreads).toHaveBeenCalledWith({
      backend: "codex",
      archived: true,
      forceRefresh: true,
      enrichDirectories: false,
      callerReason: "federation-file-pull",
    });

    const outside = path.join(root, "outside.md");
    await writeFile(outside, "outside");
    await expect(pull(outside)).rejects.toThrow("outside the thread");
    permissions.filePull = false;
    await expect(pull(filePath)).rejects.toThrow("File pull is disabled");
  });

  it("rejects archived threads with a different identity and truly missing threads", async () => {
    const registry = {
      resolveThread: vi.fn(async () => undefined),
      listThreads: vi.fn(async () => [{ ...thread!, id: "different-thread" }]),
    };
    reader = new FederationFilePullReader({
      permissions: () => permissions,
      resolveThread: (backend, threadId) => resolveFilePullThread(registry, backend, threadId),
    });
    await expect(pull(path.join(directory, "report.md"))).rejects.toThrow("thread was not found");
    registry.listThreads.mockResolvedValue([]);
    await expect(pull(path.join(directory, "report.md"))).rejects.toThrow("thread was not found");
  });

  it("reads through an authenticated gateway relay and enforces owner permissions", async () => {
    const methodCapabilities = { [FILE_PULL_MARKDOWN_METHOD]: "file_pull" as const };
    const owner = new FederationRouter({ localInstanceId: "pwr_owner", trustedRelayPeerId: "pwr_gateway", methodCapabilities });
    owner.registerHandler(FILE_PULL_MARKDOWN_METHOD, (envelope) => reader.readMarkdown(envelope.params));
    const gateway = new FederationRouter({ localInstanceId: "pwr_gateway", methodCapabilities });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "pwr_viewer", remoteInstanceId: "pwr_owner", sendEnvelope: (envelope) => { void gateway.routeEnvelope({ envelope, sourcePeerId: "pwr_viewer" }); } });
    owner.registerConnection({ peerId: "pwr_gateway", capabilities: ["file_pull", "gateway_relay"], sendEnvelope: (envelope) => { void gateway.routeEnvelope({ envelope, sourcePeerId: "pwr_owner" }); } });
    gateway.registerConnection({ peerId: "pwr_viewer", capabilities: ["file_pull", "gateway_relay"], sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    gateway.registerConnection({ peerId: "pwr_owner", capabilities: ["file_pull", "gateway_relay"], sendEnvelope: (envelope) => { void owner.routeEnvelope({ envelope, sourcePeerId: "pwr_gateway" }); } });
    const request = { method: FILE_PULL_MARKDOWN_METHOD, params: { path: path.join(directory, "report.md"), thread: identity } };
    expect(await rpc.request(request)).toMatchObject({ content: "# Owner report\n" });
    permissions.filePull = false;
    await expect(rpc.request(request)).rejects.toThrow("File pull is disabled");
  });

  it("denies disabled pulls before resolving paths or threads", async () => {
    permissions.filePull = false;
    permissions.filePullOutsideThreadDirectories = true;
    await expect(pull(path.join(directory, "report.md"))).rejects.toThrow("File pull is disabled");
    expect(resolveThread).not.toHaveBeenCalled();
  });

  it("rejects outside paths, traversal, sibling prefixes, and symlink escapes", async () => {
    const outside = path.join(root, "project-other", "secret.md");
    await mkdir(path.dirname(outside));
    await writeFile(outside, "secret");
    await symlink(outside, path.join(directory, "link.md"));
    await symlink(path.dirname(outside), path.join(directory, "escape"), "dir");
    for (const target of [outside, `${directory}/../project-other/secret.md`, path.join(directory, "link.md"), path.join(directory, "escape", "secret.md")]) {
      await expect(pull(target)).rejects.toThrow("outside the thread");
    }
    permissions.filePullOutsideThreadDirectories = true;
    expect((await pull(outside)).content).toBe("secret");
  });

  it("supports attached directories and worktrees from owner state", async () => {
    const linked = path.join(root, "linked");
    await mkdir(linked);
    await writeFile(path.join(linked, "linked.md"), "linked");
    thread!.linkedDirectories = [{ path: linked, worktreePath: directory }] as AppServerThreadSummary["linkedDirectories"];
    thread!.projectKey = undefined;
    expect((await pull(path.join(linked, "linked.md"))).content).toBe("linked");
    expect((await pull(path.join(directory, "report.md"))).content).toContain("Owner report");
  });

  it("requires a valid owner thread even with outside access enabled", async () => {
    permissions.filePullOutsideThreadDirectories = true;
    await expect(reader.readMarkdown({ path: path.join(directory, "report.md") })).rejects.toThrow("owning thread");
    thread = undefined;
    await expect(pull(path.join(directory, "report.md"))).rejects.toThrow("thread was not found");
  });

  it("denies files when a thread has no trusted directories", async () => {
    thread!.projectKey = undefined;
    await expect(pull(path.join(directory, "report.md"))).rejects.toThrow("outside the thread");
  });

  it("rejects directories, unsupported paths and oversized files", async () => {
    await mkdir(path.join(directory, "folder.md"));
    await expect(pull(path.join(directory, "folder.md"))).rejects.toThrow("regular file");
    await writeFile(path.join(directory, "script.js"), "export const ok = true;\n");
    expect(await pull(path.join(directory, "script.js"))).toEqual({
      path: path.join(directory, "script.js"),
      content: "export const ok = true;\n",
    });
    await expect(pull(path.join(directory, "archive.zip"))).rejects.toThrow("file type that can be previewed");
    await expect(pull(path.join(directory, ".env"))).rejects.toThrow("file type that can be previewed");
    await expect(pull(path.join(directory, ".env.local"))).rejects.toThrow("file type that can be previewed");
    await expect(pull(path.join(directory, "server.key"))).rejects.toThrow("file type that can be previewed");
    await expect(pull(path.join(directory, "rollout-2026.jsonl"))).rejects.toThrow("file type that can be previewed");
    await writeFile(path.join(directory, ".env"), "SECRET=1");
    await symlink(path.join(directory, ".env"), path.join(directory, "notes.txt"));
    await symlink(path.join(directory, ".env"), path.join(directory, "main.ts"));
    await expect(pull(path.join(directory, "notes.txt"))).rejects.toThrow("file type that can be previewed");
    await expect(pull(path.join(directory, "main.ts"))).rejects.toThrow("file type that can be previewed");
    await writeFile(path.join(directory, "large.md"), Buffer.alloc(FILE_PULL_MAX_BYTES + 1));
    await expect(pull(path.join(directory, "large.md"))).rejects.toThrow("too large");
  });

  it("rechecks permissions after asynchronous owner lookup", async () => {
    resolveThread.mockImplementationOnce(async () => { permissions.filePull = false; return thread; });
    await expect(pull(path.join(directory, "report.md"))).rejects.toThrow("permissions changed");
  });
});
