import { type FileHandle, open, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { exportThreadMessage } from "../app-server/thread-message-export";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createAgentOverlay, createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

it("exports the selected local or peer message verbatim to the caller with a content-free receipt", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "message-export-"));
  const text = "  # Audit\r\n\r\n" + "    code  🐙\n".repeat(6000) + "\nLast line  \n";
  const messages = [
    { id: "audit", role: "assistant" as const, text },
    { id: "later", role: "assistant" as const, text: "short continuation" },
  ];
  const replay = {
    messages,
    entries: messages.map((message) => ({ ...message, type: "message" as const })),
    pagination: { supportsPagination: false, hasPreviousPage: false },
  };
  const client = new MockBackendClient({
    initializeResult: { methods: ["thread/list", "thread/read"] },
    threads: [{ id: "source", title: "Source", titleSource: "explicit", source: "codex", linkedDirectories: [] }],
    replay,
  });
  const registry = createDesktopBackendRegistry({
    codexClient: client,
    overlayStore: createOverlayStoreMock({ overlays: { "codex:agent-thread": {
      ...createAgentOverlay(),
      extraLinkedDirectories: [{ id: "caller", kind: "local", label: "caller", path: workspace }],
    } } }),
  });
  const peer = vi.fn(async () => ({
    instanceId: "pwr_remote",
    instanceLabel: "Remote",
    thread: { id: "source", title: "Remote", titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [] },
    read: { backend: "codex" as const, threadId: "source", fetchedAt: 1000, replay },
  }));
  registry.setFederatedThreadInspectionHandler(peer);
  try {
    await registry.publishLocalEvent({ backend: "codex", notification: {
      method: "turn/started", params: { threadId: "agent-thread", turnId: "caller", turn: { id: "caller" } },
    } });
    let call = 0;
    const invoke = async (args: Record<string, unknown>, tool = "export_thread_message") => {
      const id = "export-" + ++call;
      const response = await client.emitRequest({ method: "item/tool/call", params: {
        threadId: "agent-thread", turnId: "caller", callId: id, requestId: id, namespace: "pwragent",
        tool, arguments: {
          backend: "codex", threadId: "source",
          ...(tool === "export_thread_message" ? { messageId: "audit" } : {}),
          ...args,
        },
      } } as AppServerPendingRequestNotification);
      return (response as { success: boolean; contentItems: Array<{ text: string }> });
    };
    const local = await invoke({ path: "notes/review.md" });
    expect(local).toMatchObject({ success: true });
    expect(JSON.stringify(local).length).toBeLessThan(1024);
    expect(JSON.parse(local.contentItems[0]!.text)).toMatchObject({
      exported: { path: "notes/review.md", bytes: Buffer.byteLength(text), messageId: "audit" },
    });
    expect(await readFile(path.join(workspace, "notes/review.md"), "utf8")).toBe(text);
    expect(peer).not.toHaveBeenCalled();
    const remote = await invoke({ path: "remote.md", instanceId: "pwr_remote", before: "previous", limit: 8 });
    expect(remote.success).toBe(true);
    expect(peer).toHaveBeenCalledWith({
      backend: "codex", threadId: "source", instanceId: "pwr_remote", before: "previous",
      limit: 8, includeTurns: true, includeAccounting: false,
    });
    expect(await readFile(path.join(workspace, "remote.md"), "utf8")).toBe(text);
    expect((await invoke({ path: "missing.md", messageId: "unknown" })).success).toBe(false);
    await invoke({ path: "read.md" }, "read_thread");
    expect((await readdir(workspace)).sort()).toEqual(["notes", "remote.md"]);

    // The owner can reuse a page-relative ID after the latest turn changes.
    // Keep both the prefix and length identical so neither can serve as an identity check.
    messages[0]!.id = "message-1";
    const source = { instanceId: "pwr_remote", messageId: "message-1" };
    const discovery = await invoke({
      instanceId: source.instanceId, verbatim: true, includeEntries: false, maxCharsPerEntry: 200,
    }, "read_thread");
    const { messageSha256 } = JSON.parse(discovery.contentItems[0]!.text).read.messages[0];
    expect(messageSha256).toMatch(/^[0-9a-f]{64}$/u);
    messages[0]!.text = text.slice(0, -1) + "!";
    expect((await invoke({ ...source, path: "wrong.md", messageSha256 })).success).toBe(false);
    expect((await invoke({ ...source, path: "unguarded.md" })).success).toBe(false);
    expect((await readdir(workspace)).sort()).toEqual(["notes", "remote.md"]);
    messages[0]!.text = text;
    expect((await invoke({ ...source, path: "verified.md", messageSha256 })).success).toBe(true);
    expect(await readFile(path.join(workspace, "verified.md"), "utf8")).toBe(text);
  } finally {
    await registry.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

const message = { id: "message", role: "assistant" as const, text: "private text" };

function save(filePath: string, workspace?: string, messages = [message]) {
  return exportThreadMessage({
    operation: "export_thread_message",
    context: { backend: "codex", threadId: "caller" },
    args: { backend: "codex", threadId: "source", messageId: message.id, path: filePath },
  }, messages, {
    resolveThreadWorkspaceCwd: async (backend, threadId) =>
      backend === "codex" && threadId === "caller" ? workspace : undefined,
    localFilePrivateStorageRoots: [],
  });
}

it.each([
  "", " ", ".", "..", "../escape", "a/../../escape", "a/../inside", "dir/", "/absolute",
  "C:/absolute", "C:relative", "\\\\host\\share", "..\\escape", "dir\\..\\escape", "name:stream",
  "file\0.md", "file\n.md", "CON.txt", "dir/LPT1", "dir/.. /file", ".git/config", ".codex/sessions/file",
])("refuses nonportable or unsafe destination %j before resolving the workspace", async (filePath) => {
  expect(await save(filePath)).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
});

it("fails closed without a workspace or a unique message", async () => {
  expect(await save("file.md")).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(await save("file.md", "project-name")).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(await save("file.md", undefined, [message, message])).toMatchObject({
    ok: false, error: { code: "invalid_arguments" },
  });
});

it("does not write through links, create outside parents, or replace existing files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "export-paths-"));
  try {
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await mkdir(workspace);
    await mkdir(outside);
    await symlink(outside, path.join(workspace, "linked"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(path.join(workspace, "existing.md"), "keep");
    expect((await save("linked/missing/review.md", workspace)).ok).toBe(false);
    expect((await save("file.md", path.join(workspace, "linked"))).ok).toBe(false);
    expect((await save(path.join(workspace, "absolute.md"), workspace)).ok).toBe(false);
    expect((await save("existing.md", workspace)).ok).toBe(false);
    expect(await readFile(path.join(workspace, "existing.md"), "utf8")).toBe("keep");
    if (process.platform !== "win32") {
      await symlink(path.join(outside, "missing"), path.join(workspace, "leaf"));
      expect((await save("leaf", workspace)).ok).toBe(false);
    }
    expect(await readdir(outside)).toEqual([]);
    const concurrent = await Promise.all([save("./one.md", workspace), save("one.md", workspace)]);
    expect(concurrent.filter((result) => result.ok)).toHaveLength(1);
    expect(await readFile(path.join(workspace, "one.md"), "utf8")).toBe(message.text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps partial bytes invisible and releases the destination after a failed write", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "export-interrupted-"));
  const probe = await open(path.join(workspace, "probe"), "wx");
  await probe.close();
  await rm(path.join(workspace, "probe"));
  let partialVisible: boolean | undefined;
  const spy = vi.spyOn(Object.getPrototypeOf(probe) as FileHandle, "writeFile")
    .mockImplementationOnce(async function (this: FileHandle) {
      await this.write("partial");
      partialVisible = (await readdir(workspace)).includes("out.md");
      throw new Error("interrupted");
    });
  try {
    expect((await save("out.md", workspace)).ok).toBe(false);
    expect({ partialVisible, remaining: await readdir(workspace) }).toEqual({ partialVisible: false, remaining: [] });
    expect((await save("out.md", workspace)).ok).toBe(true);
  } finally {
    spy.mockRestore();
    await rm(workspace, { recursive: true, force: true });
  }
});
