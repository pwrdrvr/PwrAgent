import fc from "fast-check";
import { expect, it } from "vitest";
import { launchInputs } from "../factory/factory-launch-inputs";

const target = { worktreePath: "/fixture", headOid: "b".repeat(40), baseOid: "c".repeat(40) };
const fork = "a".repeat(40);
const inputFiles = ["package.json", "app/package.json", "scripts/check.js", "nested/scripts/a\nb.js", "pnpm-lock.yaml",
  "nested/.npmrc", "app/tsconfig.json", "VITEST.CONFIG.TS", "app/scripts"];
const ordinary = ["src/main.ts", "docs/package.json.md", "scripts-old/a.js", "src/main.test.ts"];
const files = [...inputFiles, ...ordinary];
type Edit = { side: "branch" | "base"; path: string; value: number };

async function replay(edits: Edit[]) {
  // Start with identical trees. Reverting, deleting and re-adding a file
  // matter only through its final value on each side of the fork.
  const initial = new Map(files.map(file => [file, 1]));
  const branch = new Map(initial);
  const base = new Map(initial);
  for (const { side, path, value } of edits) {
    const tree = side === "branch" ? branch : base;
    if (value === 0) tree.delete(path);
    else tree.set(path, value);
  }
  const result = launchInputs(target, async (_, args) => {
    if (args[0] === "merge-base") return fork;
    const tree = args.at(-2) === target.headOid ? branch : base;
    return files.map(file => {
      const value = tree.get(file);
      if (value === 1) return "";
      const mode = file === "app/scripts" ? "120000" : "100644";
      const row = value ? mode + " " + fork + " " + String(value).repeat(40) + " M" : "000000 " + fork + " " + "0".repeat(40) + " D";
      return ":" + mode + " " + row + "\0" + file + "\0";
    }).join("");
  });
  const changed = files.filter(path => branch.get(path) !== initial.get(path));
  if (!changed.length || inputFiles.some(path => branch.get(path) !== initial.get(path))) {
    await expect(result).rejects.toThrow(changed.length ? /branch changes verification/ : /No changed paths/);
  } else {
    await expect(result).resolves.toEqual({
      changed,
      staleConfiguration: inputFiles.some(path => branch.get(path) !== base.get(path)),
      overlap: changed.some(path => base.get(path) !== initial.get(path)),
    });
  }
}

it("holds a branch change to a script with a newline in its Git path", () =>
  replay([{ side: "branch", path: "nested/scripts/a\nb.js", value: 2 }]));

it("holds deletion of the branch's scripts symlink", () =>
  replay([{ side: "branch", path: "app/scripts", value: 0 }]));

it("refreshes a replaced scripts directory entry on the base", () => replay([
  { side: "branch", path: "src/main.ts", value: 2 }, { side: "base", path: "app/scripts", value: 2 },
]));

it("agrees with independently edited fork, head and base trees", async () => {
  const edit = fc.record({
    side: fc.constantFrom("branch" as const, "base" as const),
    path: fc.constantFrom(...files),
    value: fc.integer({ min: 0, max: 3 }),
  });
  await fc.assert(fc.asyncProperty(fc.array(edit, { maxLength: 16, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 12), seed: 4628 });
});
