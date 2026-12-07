import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, inject, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { nativeRelayPath } from "../native-relay-path";
import { canonicalFilePathParts } from "../canonical-file-path";
import { outlinePages, outlineSource as outlineBytes } from "../file-outline/file-outline";
import { buildFileOutlineTool } from "../agent-tools/file-outline-tool";
import { buildPwrAgentCapabilityOrientation, FILE_OUTLINE } from "../agent-tools/pwragent-capability-orientation";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";

function outlineSource(file: string, source: string | Uint8Array, query?: string, offset?: number) {
  return outlineBytes(file, typeof source === "string" ? Buffer.from(source) : source, query, offset);
}

vi.mock("../native-relay-path", () => ({
  nativeRelayPath: vi.fn(() => inject("nativeHelperFixtures").markerProbe!.relay),
}));

it.each([
  ["src.tsx", "class Box {\r\n  render() { return <p />; }\r\n}", "2-2 method Box.render"],
  ["src.py", "class Store:\n    @classmethod\n    async def load(cls):\n        return 1\n\n", "2-4 function Store.load"],
  ["src.go", "package main\ntype Box[T any] struct{}\nfunc (b *Box[T]) Load() {\n}\n", "3-4 method Box.Load"],
  ["src.rs", "mod store {\n  struct Box;\n  impl Read for Box {\n    fn read(&self) {}\n  }\n}", "4-4 fn store.Read for Box.read"],
])("maps qualified declarations with inclusive ranges in %s", async (file, source, row) => {
  expect(await outlineSource(file, source)).toContain(row + "\n");
  expect(await outlineSource(file, source, "missing")).toContain("0 matching spans");
});

it("returns every matching declaration exactly once across bounded pages", async () => {
  const source = Array.from({ length: 400 }, (_, i) => `def handler_${i}(): pass`).join("\r\n");
  const rows: string[] = [];
  let offset = 0;
  while (offset < 400) {
    const page = await outlineSource("a.py", source, "HANDLER_", offset);
    expect(Buffer.byteLength(page)).toBeLessThanOrEqual(4096);
    rows.push(...page.split("\n").filter((line) => /^\d+-\d+ /.test(line)));
    const next = /next --offset (\d+)/.exec(page);
    if (!next) break;
    expect(Number(next[1])).toBeGreaterThan(offset);
    offset = Number(next[1]);
  }
  expect(rows).toEqual(Array.from({ length: 400 }, (_, i) => `${i + 1}-${i + 1} function handler_${i}`));
  await expect(outlineSource("a.py", source, "missing", 1)).rejects.toThrow("Offset");
  await expect(outlineSource("a.txt", source)).rejects.toThrow("Expected");
});

it("gates the native and MCP catalogs, orientation, workspace access and stale calls", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "file-outline-"));
  try {
    const workspace = path.join(folder, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "ok.py"), "def local(): pass\n");
    await writeFile(path.join(folder, "outside.py"), "def secret(): pass\n");
    await symlink(path.join(folder, "outside.py"), path.join(workspace, "escape.py"), "file");
    let enabled = true;
    const tool = buildFileOutlineTool({
      enabled: () => enabled, workspace: async () => workspace, roots: async () => [workspace], privateStorageRoots: [],
      run: async ({ file, source, query, offset }) => outlinePages(file, source, query, offset),
    });
    const context = { backend: "codex", threadId: "t", transport: "codex_dynamic_tool" } as const;
    const result = await tool.dispatch({ path: "ok.py" }, context);
    expect(result.ok && result.data).toContain("1-1 function local");
    for (const args of [{ path: "../outside.py" }, { path: "escape.py" }, { path: "ok.py", offset: -1 }]) {
      expect((await tool.dispatch(args, context)).ok).toBe(false);
    }
    for (enabled of [true, false]) {
      const catalog = resolveAgentToolCatalogs({ fileOutlineTool: enabled ? tool : undefined });
      const dynamic = catalog.flatMap((entry) => entry.dynamicTools).flatMap((spec) =>
        spec.type === "namespace" ? spec.tools.map(({ name }) => name) : [spec.name]);
      const mcp = catalog.flatMap((entry) => entry.router.buildMcpTools()).map(({ name }) => name);
      for (const names of [dynamic, mcp]) {
        expect(names.includes(FILE_OUTLINE)).toBe(enabled);
        expect(buildPwrAgentCapabilityOrientation((name) => names.includes(name), "codex")?.includes(FILE_OUTLINE) ?? false).toBe(enabled);
      }
    }
    expect((await tool.dispatch({ path: "ok.py" }, context)).ok).toBe(false);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it("retains function-valued fields and local bindings while omitting ordinary nested values", async () => {
  const result = await outlineSource("view.ts", [
    "class View {",
    "  private render = () => 1;",
    "  count = 1;",
    "  run() {",
    "    const handler = (function () { return 2; });",
    "    const value = 2;",
    "  }",
    "}",
  ].join("\n"));
  expect(result).toContain("2-2 property View.render\n");
  expect(result).toContain("5-5 const View.run.handler\n");
  expect(result).not.toContain("View.count");
  expect(result).not.toContain("View.run.value");
});

it("lists only Python assignment targets in unpacks, chains and annotations", async () => {
  const result = await outlineSource("pairs.py", [
    "LEFT, RIGHT = pair()",
    "(A, [B, *REST]) = make()",
    "obj[INDEX] = C = D = rhs",
    "E: Annotation = other",
  ].join("\n"));
  expect(result.split("\n").slice(1, -1)).toEqual([
    "1-1 var LEFT", "1-1 var RIGHT", "2-2 var A", "2-2 var B", "2-2 var REST",
    "3-3 var C", "3-3 var D", "4-4 var E",
  ]);
});

it("indexes the physical lines used by ranged reads", async () => {
  for (const separator of ["\u2028", "\u2029"]) {
    for (const newline of ["\r", "\r\n", "\n"]) {
      const result = await outlineSource("example.py", `# before${separator}after${newline}def target(): pass${newline}`);
      expect(result).toContain("2 lines |");
      expect(result).toContain("2-2 function target");
    }
  }
});

it("stamps the original bytes including a BOM and rejects unsupported encodings", async () => {
  const source = Buffer.from("\ufeffdef entry(): pass\r\n");
  expect(await outlineSource("example.py", source)).toContain(createHash("sha256").update(source).digest("hex").slice(0, 12));
  for (const byte of [0xe8, 0xe9]) {
    const encoded = Buffer.concat([Buffer.from("# coding: latin-1\n# "), Buffer.from([byte])]);
    await expect(outlineSource("example.py", encoded)).rejects.toThrow(/UTF-8/);
  }
});

it("reads relative paths in the active directory and absolute paths in other linked roots", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "outline-linked-"));
  try {
    const cwd = path.join(folder, "first");
    const linked = path.join(folder, "second");
    await mkdir(cwd);
    await mkdir(linked);
    await writeFile(path.join(cwd, "code.py"), "def first(): pass");
    await writeFile(path.join(linked, "code.py"), "def second(): pass");
    await writeFile(path.join(folder, "outside.py"), "def outside(): pass");
    const workspace = vi.fn(async () => cwd);
    const roots = vi.fn(async () => [linked]);
    const tool = buildFileOutlineTool({
      enabled: () => true, workspace, roots, privateStorageRoots: [],
      run: async ({ file, source }) => outlinePages(file, source),
    });
    const call = (file: string) => tool.dispatch({ path: file }, { backend: "codex", threadId: "t", transport: "mcp" });
    expect(await call("code.py")).toMatchObject({ ok: true, data: expect.stringContaining("first") });
    expect(roots).not.toHaveBeenCalled();
    expect(await call(path.join(linked, "code.py"))).toMatchObject({ ok: true, data: expect.stringContaining("second") });
    expect(workspace).toHaveBeenCalledTimes(1);
    expect(await call(path.relative(cwd, path.join(linked, "code.py")))).toMatchObject({ ok: true, data: expect.stringContaining("second") });
    expect(await call(path.join(cwd, "code.py"))).toMatchObject({ ok: true, data: expect.stringContaining("first") });
    expect(await call(path.join(folder, "outside.py"))).toMatchObject({ ok: false });

    await writeFile(path.join(cwd, "ignored.db"), "");
    await symlink(path.join(cwd, "ignored.db"), path.join(cwd, "alias.py"), "file");
    vi.mocked(nativeRelayPath).mockClear();
    expect(await call("alias.py")).toMatchObject({ ok: false, message: expect.stringMatching(/source file/) });
    expect(nativeRelayPath).not.toHaveBeenCalled();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it("admits at most two calls across catalogs before resolving or reading source", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "outline-parallel-"));
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let started = 0;
  const options = {
    enabled: () => true, privateStorageRoots: [], roots: async () => [folder],
    workspace: async () => {
      if (++started === 2) entered.resolve();
      await release.promise;
      return folder;
    },
  };
  const controller = new AbortController();
  const calls = Array.from({ length: 5 }, (_, i) => buildFileOutlineTool(options).dispatch({ path: "missing.py" }, {
    backend: "codex", threadId: "t", transport: "mcp", signal: i === 2 ? controller.signal : undefined,
  }));
  try {
    await entered.promise;
    expect(started).toBe(2);
    controller.abort();
    expect(await calls[2]).toMatchObject({ ok: false });
    expect(started).toBe(2);
  } finally {
    release.resolve();
    await Promise.all(calls);
    await rm(folder, { recursive: true, force: true });
  }
  expect(started).toBe(4);
});

it("reads exact bytes via the native directory walk and rejects links at either step", async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "outline-native-")));
  try {
    const dir = path.join(folder, "data");
    await mkdir(dir);
    const source = path.join(dir, "sample.py");
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0xe9, 13, 10]);
    await writeFile(source, bytes);
    const read = (file: string) => promisify(execFile)(nativeRelayPath(), ["--outline-source", ...canonicalFilePathParts(file)], { encoding: "buffer" });
    expect((await read(source)).stdout).toEqual(bytes);
    await symlink(dir, path.join(folder, "alias"), process.platform === "win32" ? "junction" : "dir");
    await symlink(source, path.join(dir, "alias.py"), "file");
    for (const alias of [path.join(folder, "alias", "sample.py"), path.join(dir, "alias.py")]) {
      await expect(read(alias)).rejects.toMatchObject({ stdout: Buffer.alloc(0) });
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it("finds the displayed Rust implementation name when its header spans lines", async () => {
  const source = "impl Read for\n    Store {\n    fn save() {}\n}";
  expect(await outlineSource("store.rs", source, "read for store.save")).toContain("3-3 fn Read for Store.save\n");
});

it("maps Python type aliases to their own name and range", async () => {
  const source = "type Pair[T] = tuple[\n    T, T\n]\n";
  expect((await outlineSource("alias.py", source)).split("\n").slice(1, -1)).toEqual(["1-3 type Pair"]);
});

it("omits the Go blank identifier in interface assertions and grouped bindings", async () => {
  const source = "package p\nvar _ Reader = (*Store)(nil)\nvar _, item = pair()\nfunc _() { var hidden int }";
  expect((await outlineSource("store.go", source)).split("\n").slice(1, -1)).toEqual(["3-3 var item"]);
});

it("reuses unchanged pages across catalogs and checks fresh bytes and access on every read", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "outline-pages-"));
  const file = path.join(folder, "pages.py");
  let roots = [folder];
  const run = vi.fn(async ({ file, source, query, offset }: { file: string; source: Uint8Array; query?: string; offset?: number }) =>
    outlinePages(file, source, query, offset));
  const call = (offset = 0) => buildFileOutlineTool({
    enabled: () => true, workspace: async () => undefined, roots: async () => roots, privateStorageRoots: [], run,
  }).dispatch({ path: file, offset }, { backend: "codex", threadId: "t", transport: "mcp" });
  try {
    const original = Array.from({ length: 220 }, (_, i) => "def callback_" + i + "(): pass").join("\n");
    await writeFile(file, original);
    const first = await call();
    expect(first.ok).toBe(true);
    const offset = Number(/next --offset (\d+)/.exec(first.ok ? String(first.data) : "")?.[1]);
    expect(offset).toBeGreaterThan(0);
    expect(await call(offset)).toMatchObject({ ok: true, data: expect.stringContaining("callback_219") });
    expect(run).toHaveBeenCalledTimes(1);
    roots = [];
    expect(await call(offset)).toMatchObject({ ok: false });
    roots = [folder];
    await writeFile(file, original.replaceAll("callback_", "modified_"));
    expect(await call(offset)).toMatchObject({ ok: true, data: expect.stringContaining("modified_219") });
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
