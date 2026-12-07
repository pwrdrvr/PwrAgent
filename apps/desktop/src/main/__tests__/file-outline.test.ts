import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { outlineSource } from "../file-outline/file-outline";
import { buildFileOutlineTool } from "../agent-tools/file-outline-tool";
import { buildPwrAgentCapabilityOrientation, FILE_OUTLINE } from "../agent-tools/pwragent-capability-orientation";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";

it.each([
  ["src.tsx", "class Box {\r\n  render() { return <p />; }\r\n}", "2-2 method Box.render"],
  ["src.py", "class Store:\n    @classmethod\n    async def load(cls):\n        return 1\n\n", "2-4 function Store.load"],
  ["src.go", "package main\ntype Box[T any] struct{}\nfunc (b *Box[T]) Load() {\n}\n", "3-4 method Box.Load"],
  ["src.rs", "mod store {\n  struct Box;\n  impl Read for Box {\n    fn read(&self) {}\n  }\n}", "4-4 fn store.Read for Box.read"],
])("maps qualified declarations with inclusive ranges in %s", (file, source, row) => {
  expect(outlineSource(file, source)).toContain(row + "\n");
  expect(outlineSource(file, source, "missing")).toContain("0 matching spans");
});

it("returns every matching declaration exactly once across bounded pages", () => {
  const source = Array.from({ length: 400 }, (_, i) => `def handler_${i}(): pass`).join("\r\n");
  const rows: string[] = [];
  let offset = 0;
  while (offset < 400) {
    const page = outlineSource("a.py", source, "HANDLER_", offset);
    expect(Buffer.byteLength(page)).toBeLessThanOrEqual(4096);
    rows.push(...page.split("\n").filter((line) => /^\d+-\d+ /.test(line)));
    const next = /next --offset (\d+)/.exec(page);
    if (!next) break;
    expect(Number(next[1])).toBeGreaterThan(offset);
    offset = Number(next[1]);
  }
  expect(rows).toEqual(Array.from({ length: 400 }, (_, i) => `${i + 1}-${i + 1} function handler_${i}`));
  expect(() => outlineSource("a.py", source, "missing", 1)).toThrow("Offset");
  expect(() => outlineSource("a.txt", source)).toThrow("Expected");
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
      enabled: () => enabled, workspace: async () => workspace, privateStorageRoots: [],
      run: async ({ file, source, query, offset }) => outlineSource(file, source, query, offset),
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
