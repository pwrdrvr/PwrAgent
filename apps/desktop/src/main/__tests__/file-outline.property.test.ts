import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, inject, it, vi } from "vitest";
import { buildFileOutlineTool } from "../agent-tools/file-outline-tool";
import { outlinePages, outlineSource } from "../file-outline/file-outline";

vi.mock("../native-relay-path", () => ({
  nativeRelayPath: vi.fn(() => inject("nativeHelperFixtures").markerProbe!.relay),
}));

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

// Shrunk MBT counterexample: padLen=3, astralCount=95 caused row.slice(0, 199)
// to split a UTF-16 surrogate pair in half before appending "…".
it("never splits a UTF-16 surrogate pair when truncating long symbol rows", async () => {
  const shrunk = `function ${"a".repeat(3)}${"𝐀".repeat(95)}() {}\n`;
  const shrunkOut = await outlineSource("astral.ts", Buffer.from(shrunk, "utf8"));
  expect(hasLoneSurrogate(shrunkOut)).toBe(false);

  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 10 }),
      fc.integer({ min: 95, max: 120 }),
      async (padLen, astralCount) => {
        const source = `def ${"a".repeat(padLen)}${"𝐀".repeat(astralCount)}(): pass\n`;
        const page = await outlineSource("astral.py", Buffer.from(source, "utf8"));
        expect(hasLoneSurrogate(page)).toBe(false);
        expect(Buffer.byteLength(page, "utf8")).toBeLessThanOrEqual(4096);
      },
    ),
    { numRuns: 20 },
  );
});

// Shrunk MBT counterexample: offset === spans.length silently returned an empty
// page when spans.length > 0 instead of rejecting out-of-range offsets.
it("rejects out-of-range offsets at or past the span count while allowing offset 0 for empty matches", async () => {
  const source = Buffer.from("def a(): pass\ndef b(): pass\n", "utf8");
  await expect(outlineSource("two.py", source, "", 2)).rejects.toThrow("Offset");
  await expect(outlineSource("two.py", source, "", 3)).rejects.toThrow("Offset");
  expect(await outlineSource("two.py", source, "missing", 0)).toContain("0 matching spans");
  await expect(outlineSource("two.py", source, "missing", 1)).rejects.toThrow("Offset");
});

// Scaling regression: inserting batched pages in forward order left upcoming
// pages (page 1, 2, ...) at the oldest LRU position, causing interleaved peeks
// to evict them and trigger repeated full worker parses (4 runs instead of 2).
it("keeps upcoming paginated pages hot in LRU cache across interleaved outlines", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "outline-lru-"));
  try {
    const mkLarge = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `def ${prefix}_${i}(): pass`).join("\n") + "\n";
    const largeA = path.join(folder, "largeA.py");
    const largeB = path.join(folder, "largeB.py");
    const peekC = path.join(folder, "peekC.py");
    await writeFile(largeA, mkLarge("alpha", 12000));
    await writeFile(largeB, mkLarge("beta", 12000));
    await writeFile(peekC, mkLarge("gamma", 4000));

    let workerRunsA = 0;
    let workerRunsB = 0;
    const tool = buildFileOutlineTool({
      enabled: () => true,
      workspace: async () => folder,
      roots: async () => [folder],
      privateStorageRoots: [],
      run: async ({ file, source, query, offset }) => {
        if (path.basename(file) === "largeA.py") workerRunsA++;
        if (path.basename(file) === "largeB.py") workerRunsB++;
        return outlinePages(file, source, query, offset);
      },
    });
    const ctx = { backend: "codex", threadId: "t", transport: "mcp" } as const;
    const firstA = await tool.dispatch({ path: largeA, offset: 0 }, ctx);
    const firstB = await tool.dispatch({ path: largeB, offset: 0 }, ctx);
    expect(firstA.ok && firstB.ok).toBe(true);
    await tool.dispatch({ path: peekC, offset: 0 }, ctx);

    let offA = Number(/next --offset (\d+)/.exec(String(firstA.ok ? firstA.data : ""))?.[1]);
    let offB = Number(/next --offset (\d+)/.exec(String(firstB.ok ? firstB.data : ""))?.[1]);
    for (let step = 0; step < 16; step++) {
      const resA = await tool.dispatch({ path: largeA, offset: offA }, ctx);
      const resB = await tool.dispatch({ path: largeB, offset: offB }, ctx);
      expect(resA.ok && resB.ok).toBe(true);
      offA = Number(/next --offset (\d+)/.exec(String(resA.ok ? resA.data : ""))?.[1]);
      offB = Number(/next --offset (\d+)/.exec(String(resB.ok ? resB.data : ""))?.[1]);
    }
    expect({ workerRunsA, workerRunsB }).toEqual({ workerRunsA: 1, workerRunsB: 1 });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it("maintains byte bounds, completeness, monotonicity, and line accuracy across languages", async () => {
  const ident = fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9_]{0,10}$/);
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("ts", "py", "go", "rs"),
      fc.constantFrom("\n", "\r\n", "\r"),
      fc.array(ident, { minLength: 1, maxLength: 18, size: "max" }),
      async (lang, eol, names) => {
        const unique = [...new Set(names)];
        const src = lang === "ts"
          ? unique.map((n, i) => i % 2 === 0 ? `class C_${n} { m_${n}() {} }` : `function f_${n}() {}`).join(eol) + eol
          : lang === "py"
            ? unique.map((n, i) => i % 2 === 0 ? `class C_${n}:${eol}    def m_${n}(self): pass` : `def f_${n}(): pass`).join(eol) + eol
            : lang === "go"
              ? `package p${eol}` + unique.map((n, i) => i % 2 === 0 ? `type T_${n} struct{}${eol}func (t *T_${n}) M_${n}() {}` : `func F_${n}() {}`).join(eol) + eol
              : unique.map((n, i) => i % 2 === 0 ? `struct S_${n};${eol}impl S_${n} { fn m_${n}(&self) {} }` : `fn f_${n}() {}`).join(eol) + eol;

        const bytes = Buffer.from(src, "utf8");
        const pages = await outlinePages(`sample.${lang}`, bytes, "", 0, { maxPages: 64 });
        const rows: string[] = [];
        for (const page of pages) {
          expect(Buffer.byteLength(page.text, "utf8")).toBeLessThanOrEqual(4096);
          expect(hasLoneSurrogate(page.text)).toBe(false);
          rows.push(...page.text.split("\n").filter((line) => /^\d+-\d+ /.test(line)));
        }
        const total = Number(/\| (\d+) matching spans/.exec(pages[0]!.text)?.[1]);
        expect(rows.length).toBe(total);
        const physicalLines = src.split(/\r\n|\r|\n/);
        let prevStart = 0;
        for (const row of rows) {
          const match = /^(\d+)-(\d+) \S+ (.+)$/.exec(row)!;
          const start = Number(match[1]);
          const end = Number(match[2]);
          expect(start).toBeGreaterThanOrEqual(prevStart);
          expect(end).toBeGreaterThanOrEqual(start);
          prevStart = start;
          const leaf = match[3]!.split(".").at(-1)!;
          expect(physicalLines.slice(start - 1, end).join("\n")).toContain(leaf);
        }
      },
    ),
    { numRuns: 12 },
  );
});
