import fc from "fast-check";
import { expect, it } from "vitest";
import { launchInputs, preserveIgnoredFiles } from "../factory/factory-launch-inputs";

const target = { worktreePath: "/fixture", headOid: "b".repeat(40), baseOid: "c".repeat(40) };
const fork = "a".repeat(40);
const inputFiles = ["package.json", "app/package.json", "scripts/check.js", "nested/scripts/a\nb.js", "pnpm-lock.yaml",
  "nested/.npmrc", "app/tsconfig.json", "VITEST.CONFIG.TS", "app/scripts"];
const ordinary = ["src/main.ts", "docs/package.json.md", "scripts-old/a.js", "src/main.test.ts"];
const files = [...inputFiles, ...ordinary];
type Edit = { side: "branch" | "base"; path: string; value: number };

it("protects ignored files and directories intersecting incoming additions in one Git read", async () => {
  const entry = fc.constantFrom(".npmrc", "app", "app/config", "app/config/local", "apple", "app/local");
  const trees = fc.array(fc.tuple(entry, entry), { minLength: 1, maxLength: 12, size: "max" });
  await fc.assert(fc.asyncProperty(trees, async pairs => {
    const local = pairs.map(([file], i) => i + "/" + file);
    const incoming = pairs.map(([, file], i) => i + "/" + file);
    const collision = local.some(a => incoming.some(b => a === b || a.startsWith(b + "/") || b.startsWith(a + "/")));
    let calls = 0;
    const result = preserveIgnoredFiles("/fixture", incoming, async () => {
      calls++;
      return local.map(file => file + (file.endsWith("/app") ? "/\0" : "\0")).join("");
    });
    if (collision) await expect(result).rejects.toThrow(/ignored path/);
    else await expect(result).resolves.toBeUndefined();
    expect(calls).toBe(1);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5), seed: 3709 });
});

it("bounds both verification diffs to path and status bytes", async () => {
  const paths = [" src/main.ts", "pnpm-lock.yaml"];
  const sizes: number[] = [];
  const inputs = await launchInputs(target, async (_, args) => {
    if (args[0] === "merge-base") return fork;
    const tip = args.at(-2);
    const file = paths[tip === target.headOid ? 0 : 1];
    const status = args.includes("--name-status") ? "M" : ":100644 100644 " + fork + " " + tip + " M";
    const row = status + "\0" + file + "\0";
    sizes.push(Buffer.byteLength(row));
    return row;
  });
  expect(inputs).toEqual({ changed: [paths[0]], staleConfiguration: true, overlap: false, additions: [] });
  expect(sizes).toEqual(paths.map(path => Buffer.byteLength(path) + 3));
});

it("holds a missing path in the upstream delta", async () => {
  await expect(launchInputs(target, async (_, args) => {
    if (args[0] === "merge-base") return fork;
    return args.at(-2) === target.headOid ? "M\0src/main.ts\0" : "D\0\0";
  })).rejects.toThrow(/complete branch history/);
});

// Each side independently creates files in an empty tree. A file in the
// combined tree cannot also be a directory, even with no same-name edits.
async function additions(branch: string[], base: string[]) {
  const inputs = launchInputs(target, async (_, args) => {
    if (args[0] === "merge-base") return fork;
    const paths = args.at(-2) === target.headOid ? branch : base;
    return paths.map(path => "A\0" + path + "\0").join("");
  });
  const conflict = branch.some(a => base.some(b => a.startsWith(b + "/") || b.startsWith(a + "/")));
  if (conflict) {
    await expect(inputs).rejects.toThrow(/file and directory/i);
  } else {
    await expect(inputs).resolves.toEqual({
      changed: branch, overlap: branch.some(file => base.includes(file)), staleConfiguration: false, additions: base,
    });
  }
}

it("holds a branch file blocking a new upstream directory", () => additions(["src/tools"], ["src/tools/bin/run"]));
it("holds an upstream file blocking a new branch directory", () => additions(["src/tools/run"], ["src/tools"]));

it("allows replacing a file both sides deleted with a directory", async () => {
  const inputs = await launchInputs(target, async (_, args) => {
    if (args[0] === "merge-base") return fork;
    return "D\0src/tools\0" + (args.at(-2) === target.headOid ? "A\0src/tools/run\0" : "");
  });
  expect(inputs.overlap).toBe(true);
});

it("agrees with the combined file tree for independent additions", async () => {
  const path = fc.constantFrom("tools", "toolshed/run", "tools/main", "tools/main/run", "tools/readme");
  const trees = fc.array(fc.tuple(path, path), { minLength: 1, maxLength: 8, size: "max" });
  await fc.assert(fc.asyncProperty(trees, pairs =>
    additions(pairs.map(([a], i) => i + "/" + a), pairs.map(([, b], i) => i + "/" + b))),
    { numRuns: Number(process.env.MBT_RUNS ?? 5), seed: 11594 });
});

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
      return (value ? "M" : "D") + "\0" + file + "\0";
    }).join("");
  });
  const changed = files.filter(path => branch.get(path) !== initial.get(path));
  if (!changed.length || inputFiles.some(path => branch.get(path) !== initial.get(path))) {
    await expect(result).rejects.toThrow(changed.length ? /branch changes verification/ : /No changed paths/);
  } else {
    await expect(result).resolves.toEqual({
      changed,
      additions: [],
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
