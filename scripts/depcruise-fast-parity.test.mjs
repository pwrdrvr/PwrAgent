import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cruise } from "dependency-cruiser";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import config from "../.dependency-cruiser.cjs";

const deriveReachablesModule = await import(
  pathToFileURL(
    resolve(import.meta.dirname, "../node_modules/dependency-cruiser/src/analyze/derive/reachable.mjs"),
  ).href
);
const deriveReachables = deriveReachablesModule.default;

function referenceReachable(adjacency, start, target) {
  if (start === target) return false;
  const visited = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const next of adjacency.get(cur) ?? []) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function isValidPath(adjacency, start, target, via) {
  if (!Array.isArray(via) || via.length === 0) return false;
  let cur = start;
  for (const step of via) {
    const edges = adjacency.get(cur) ?? [];
    if (!edges.includes(step.name)) return false;
    cur = step.name;
  }
  return cur === target;
}

const graphArb = fc.integer({ min: 2, max: 14 }).chain((size) => {
  const names = Array.from({ length: size }, (_, index) => {
    const bucket = index % 3;
    if (bucket === 0) return `renderer/mod-${index}.ts`;
    if (bucket === 1) return `shared/mod-${index}.ts`;
    return `main/mod-${index}.ts`;
  });
  return fc
    .array(
      fc.tuple(
        fc.integer({ min: 0, max: size - 1 }),
        fc.integer({ min: 0, max: size - 1 }),
      ),
      { maxLength: size * 3 },
    )
    .map((edges) => {
      const uniqueEdges = new Map(names.map((name) => [name, new Set()]));
      for (const [fromIdx, toIdx] of edges) {
        uniqueEdges.get(names[fromIdx]).add(names[toIdx]);
      }
      return names.map((source) => ({
        source,
        dependencies: [...uniqueEdges.get(source)].map((resolved) => ({
          resolved,
          dependencyTypes: ["local"],
        })),
      }));
    });
});

describe("deriveReachables linear-time parity oracle", () => {
  it("matches brute-force reachability for reachable:true and reachable:false rules across random directed graphs", () => {
    const ruleSet = {
      forbidden: [
        {
          name: "renderer-cannot-reach-main",
          severity: "error",
          from: { path: "^renderer/" },
          to: { reachable: true, path: "^main/" },
        },
        {
          name: "main-must-be-reachable-from-renderer",
          severity: "error",
          from: { path: "^renderer/" },
          to: { reachable: false, path: "^main/" },
        },
      ],
    };

    fc.assert(
      fc.property(graphArb, (graph) => {
        const adjacency = new Map(
          graph.map((mod) => [mod.source, mod.dependencies.map((dep) => dep.resolved)]),
        );
        const result = deriveReachables(graph, ruleSet);

        for (const mod of result) {
          if (mod.source.startsWith("renderer/")) {
            const expectedTargets = graph
              .map((candidate) => candidate.source)
              .filter((target) => target.startsWith("main/") && referenceReachable(adjacency, mod.source, target))
              .sort();
            const entry = (mod.reaches ?? []).find(
              (item) => item.asDefinedInRule === "renderer-cannot-reach-main",
            );
            const actualTargets = (entry?.modules ?? []).map((item) => item.source).sort();
            expect(actualTargets).toEqual(expectedTargets);
            for (const reached of entry?.modules ?? []) {
              expect(isValidPath(adjacency, mod.source, reached.source, reached.via)).toBe(true);
            }
          }

          if (mod.source.startsWith("main/")) {
            const expectedReachable = graph
              .map((candidate) => candidate.source)
              .some((from) => from.startsWith("renderer/") && referenceReachable(adjacency, from, mod.source));
            const entry = (mod.reachable ?? []).find(
              (item) => item.asDefinedInRule === "main-must-be-reachable-from-renderer",
            );
            expect(entry?.value ?? false).toBe(expectedReachable);
          }
        }
      }),
      { numRuns: 40 },
    );
  });

  it("preserves capturing-group reachability rules", () => {
    const graph = [
      { source: "pkg/alpha/a.ts", dependencies: [{ resolved: "shared/mid.ts", dependencyTypes: ["local"] }] },
      { source: "shared/mid.ts", dependencies: [{ resolved: "forbidden/alpha/x.ts", dependencyTypes: ["local"] }] },
      { source: "forbidden/alpha/x.ts", dependencies: [] },
      { source: "forbidden/beta/y.ts", dependencies: [] },
      { source: "pkg/beta/b.ts", dependencies: [{ resolved: "shared/mid.ts", dependencyTypes: ["local"] }] },
    ];
    const ruleSet = {
      forbidden: [
        {
          name: "no-matching-group-reach",
          severity: "error",
          from: { path: "^pkg/([^/]+)/" },
          to: { reachable: true, path: "^forbidden/$1/" },
        },
      ],
    };
    const result = deriveReachables(graph, ruleSet);
    const alpha = result.find((m) => m.source === "pkg/alpha/a.ts");
    const beta = result.find((m) => m.source === "pkg/beta/b.ts");
    expect(alpha.reaches?.[0]?.modules.map((m) => m.source)).toEqual(["forbidden/alpha/x.ts"]);
    expect(beta.reaches).toBeUndefined();
  });
});

describe("depcruise incremental content cache parity", () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  function createWorkspace(files) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pwragent-depcruise-inc-")));
    tempDirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    return root;
  }

  function writeSource(root, rel, content) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }

  async function runCruise(root, { cacheFolder, ruleSet = { forbidden: config.forbidden } } = {}) {
    const prev = process.cwd();
    try {
      process.chdir(root);
      const { output } = await cruise(["packages", "apps/desktop/src"], {
        validate: true,
        ruleSet,
        outputType: "json",
        ...(cacheFolder ? { cache: { folder: cacheFolder, strategy: "content" } } : {}),
      });
      return typeof output === "string" ? JSON.parse(output) : output;
    } finally {
      process.chdir(prev);
    }
  }

  function violationSignature(cruiseResult) {
    return cruiseResult.summary.violations
      .map((v) => `${v.rule.name}|${v.from}|${v.to}`)
      .sort();
  }

  it("matches cold cruise on direct edits, transitive reachable violations, cycles, file shadows, deletions, and rule updates", async () => {
    const root = createWorkspace({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "packages/shared/src/bridge.ts": "export const value = 1;\n",
      "packages/shared/src/cycle-a.ts": "import { b } from './cycle-b';\nexport const a = b + 1;\n",
      "packages/shared/src/cycle-b.ts": "export const b = 1;\n",
      "apps/desktop/src/main/secret.ts": "export const secret = 42;\n",
      "apps/desktop/src/renderer/app.ts": "import { value } from '../../../../packages/shared/src/bridge';\nimport { helper } from './helper';\nexport const app = value + helper;\n",
      "apps/desktop/src/renderer/helper/index.ts": "export const helper = 2;\n",
    });
    const cacheFolder = join(root, ".depcruise-cache");

    // 1. Seed clean cache
    const seeded = await runCruise(root, { cacheFolder });
    expect(violationSignature(seeded)).toEqual([]);

    // 2. Transitive reachable violation via editing ONLY the middle shared file
    writeSource(
      root,
      "packages/shared/src/bridge.ts",
      "import { secret } from '../../../apps/desktop/src/main/secret';\nexport const value = secret;\n",
    );
    const incTransitive = await runCruise(root, { cacheFolder });
    const coldTransitive = await runCruise(root);
    expect(violationSignature(incTransitive)).toEqual(violationSignature(coldTransitive));
    expect(violationSignature(incTransitive)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/app.ts|apps/desktop/src/main/secret.ts",
    );
    expect(violationSignature(incTransitive)).toContain(
      "shared-is-a-leaf|packages/shared/src/bridge.ts|apps/desktop/src/main/secret.ts",
    );

    // 3. Revert middle file -> returns clean
    writeSource(root, "packages/shared/src/bridge.ts", "export const value = 1;\n");
    const incReverted = await runCruise(root, { cacheFolder });
    expect(violationSignature(incReverted)).toEqual([]);

    // 4. Introduce a circular dependency by editing 1 file
    writeSource(
      root,
      "packages/shared/src/cycle-b.ts",
      "import { a } from './cycle-a';\nexport const b = a + 1;\n",
    );
    const incCycle = await runCruise(root, { cacheFolder });
    const coldCycle = await runCruise(root);
    expect(violationSignature(incCycle)).toEqual(violationSignature(coldCycle));
    expect(violationSignature(incCycle).some((sig) => sig.startsWith("no-circular|"))).toBe(true);

    // Fix cycle
    writeSource(root, "packages/shared/src/cycle-b.ts", "export const b = 1;\n");
    expect(violationSignature(await runCruise(root, { cacheFolder }))).toEqual([]);

    // 5. Add a new file that shadows `./helper` (`helper/index.ts` -> `helper.ts`)
    //    and introduces a forbidden import from the unchanged `app.ts`
    writeSource(
      root,
      "apps/desktop/src/renderer/helper.ts",
      "import { secret } from '../main/secret';\nexport const helper = secret;\n",
    );
    const incShadow = await runCruise(root, { cacheFolder });
    const coldShadow = await runCruise(root);
    expect(violationSignature(incShadow)).toEqual(violationSignature(coldShadow));
    expect(violationSignature(incShadow)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/app.ts|apps/desktop/src/main/secret.ts",
    );

    // 6. Delete the shadowing file -> unchanged `app.ts` resolves back to clean `helper/index.ts`
    unlinkSync(join(root, "apps/desktop/src/renderer/helper.ts"));
    const incDeleted = await runCruise(root, { cacheFolder });
    const coldDeleted = await runCruise(root);
    expect(violationSignature(incDeleted)).toEqual(violationSignature(coldDeleted));
    expect(violationSignature(incDeleted)).toEqual([]);

    // 6b. Previously unresolved relative import resolves once the target file is added
    writeSource(
      root,
      "apps/desktop/src/renderer/lazy-consumer.ts",
      "import { added } from './later-added';\nexport const consumed = added;\n",
    );
    const incUnresolved = await runCruise(root, { cacheFolder });
    expect(violationSignature(incUnresolved)).toEqual([]);

    writeSource(
      root,
      "apps/desktop/src/renderer/later-added.ts",
      "import { secret } from '../main/secret';\nexport const added = secret;\n",
    );
    const incResolvedAdded = await runCruise(root, { cacheFolder });
    const coldResolvedAdded = await runCruise(root);
    expect(violationSignature(incResolvedAdded)).toEqual(violationSignature(coldResolvedAdded));
    expect(violationSignature(incResolvedAdded)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/lazy-consumer.ts|apps/desktop/src/main/secret.ts",
    );
    unlinkSync(join(root, "apps/desktop/src/renderer/later-added.ts"));
    unlinkSync(join(root, "apps/desktop/src/renderer/lazy-consumer.ts"));
    expect(violationSignature(await runCruise(root, { cacheFolder }))).toEqual([]);

    // 7. Changing ruleSet invalidates full cache hit and reports the new rule violation
    const customRuleSet = {
      forbidden: [
        ...config.forbidden,
        {
          name: "no-renderer-to-helper-index",
          severity: "error",
          from: { path: "^apps/desktop/src/renderer/app\\.ts$" },
          to: { path: "^apps/desktop/src/renderer/helper/index\\.ts$" },
        },
      ],
    };
    const incRuleChange = await runCruise(root, { cacheFolder, ruleSet: customRuleSet });
    const coldRuleChange = await runCruise(root, { ruleSet: customRuleSet });
    expect(violationSignature(incRuleChange)).toEqual(violationSignature(coldRuleChange));
    expect(violationSignature(incRuleChange)).toContain(
      "no-renderer-to-helper-index|apps/desktop/src/renderer/app.ts|apps/desktop/src/renderer/helper/index.ts",
    );
  });
});
