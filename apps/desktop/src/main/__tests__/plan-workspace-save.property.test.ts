import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isPathInside, savePlanMarkdown } from "../plan-workspace-save";
import { planSaveFileName } from "../../shared/plan-workspace-save";

// Rule: Save to workspace writes only a new file directly inside
// `<working folder>/plans/`, whatever the plan text says, and never writes
// through or over an existing file or link.

let tempDir: string;
let root: string;

beforeEach(() => {
  tempDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-plan-save-")));
  root = path.join(tempDir, "repo");
  mkdirSync(root);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("planSaveFileName", () => {
  it("names only a plain Markdown file, for any plan text and attempt", () => {
    fc.assert(fc.property(
      fc.string({ unit: "binary", maxLength: 200 }),
      fc.integer({ min: 1, max: 60 }),
      (markdown, attempt) => {
        const name = planSaveFileName(markdown, attempt);
        expect(name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/);
        expect(name.length).toBeLessThanOrEqual(64 + 3);
        const resolved = path.resolve("/root/plans", name);
        expect(path.dirname(resolved)).toBe(path.resolve("/root/plans"));
      },
    ));
  });

  it("keeps hostile headings inside the folder", () => {
    for (const heading of ["../../etc/passwd", "/abs/path", "..", ".env", "C:\\Windows\\x", "a/b\\c", "\0nul"]) {
      expect(planSaveFileName(`# ${heading}`)).toMatch(/^[a-z0-9-]+\.md$/);
    }
    expect(planSaveFileName("# ..")).toBe("plan.md");
    expect(planSaveFileName("## Retry failed uploads\n\nBody")).toBe("retry-failed-uploads.md");
    expect(planSaveFileName("Retry", 3)).toBe("retry-3.md");
  });
});

describe("isPathInside", () => {
  it("agrees with a prefix check on normalized segments", () => {
    const segment = fc.constantFrom("a", "b", "..", ".", "plans", "a..b");
    fc.assert(fc.property(fc.array(segment, { maxLength: 6 }), (segments) => {
      const base = path.resolve("/r/w");
      const candidate = path.resolve(base, ...segments);
      const expected = candidate === base || candidate.startsWith(base + path.sep);
      expect(isPathInside(base, candidate)).toBe(expected);
    }));
  });
});

describe("savePlanMarkdown", () => {
  it("writes a new file under plans/ and numbers a taken name", async () => {
    const first = await savePlanMarkdown(root, "# Retry uploads\n\n1. Add policy");
    const second = await savePlanMarkdown(root, "# Retry uploads\n\nSecond draft");
    expect(first).toEqual({ ok: true, relativePath: "plans/retry-uploads.md", path: path.join(root, "plans", "retry-uploads.md") });
    expect(second).toMatchObject({ ok: true, relativePath: "plans/retry-uploads-2.md" });
    expect(readFileSync(path.join(root, "plans", "retry-uploads.md"), "utf8")).toBe("# Retry uploads\n\n1. Add policy\n");
    expect(readFileSync(path.join(root, "plans", "retry-uploads-2.md"), "utf8")).toContain("Second draft");
  });

  // Creating links needs extra privileges on Windows.
  it.skipIf(process.platform === "win32")("refuses a plans folder that links out of the working folder", async () => {
    const outside = path.join(tempDir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(root, "plans"), "dir");
    const result = await savePlanMarkdown(root, "# Escape");
    expect(result.ok).toBe(false);
    expect(existsSync(path.join(outside, "escape.md"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("never writes through a link that already holds the name", async () => {
    mkdirSync(path.join(root, "plans"));
    const victim = path.join(tempDir, "victim.txt");
    writeFileSync(victim, "keep");
    symlinkSync(victim, path.join(root, "plans", "target.md"));
    const result = await savePlanMarkdown(root, "# Target");
    expect(result).toMatchObject({ ok: true, relativePath: "plans/target-2.md" });
    expect(readFileSync(victim, "utf8")).toBe("keep");
  });

  it("refuses a plans entry that is a file, an empty plan, and a relative root", async () => {
    writeFileSync(path.join(root, "plans"), "not a folder");
    expect((await savePlanMarkdown(root, "# A")).ok).toBe(false);
    expect((await savePlanMarkdown(root, "   \n")).ok).toBe(false);
    expect((await savePlanMarkdown("relative/root", "# A")).ok).toBe(false);
  });
});
