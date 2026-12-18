import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cruise } from "dependency-cruiser";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import config from "../.dependency-cruiser.cjs";

const extractTSConfigModule = await import(
  pathToFileURL(
    resolve(import.meta.dirname, "../node_modules/dependency-cruiser/src/config-utl/extract-ts-config.mjs"),
  ).href
);
const extractTSConfig = extractTSConfigModule.default;

const deriveReachablesModule = await import(
  pathToFileURL(
    resolve(import.meta.dirname, "../node_modules/dependency-cruiser/src/analyze/derive/reachable.mjs"),
  ).href
);
const deriveReachables = deriveReachablesModule.default;

const cacheModule = await import(
  pathToFileURL(
    resolve(import.meta.dirname, "../node_modules/dependency-cruiser/src/cache/cache.mjs"),
  ).href
);
const Cache = cacheModule.default;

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

  function readCache(cacheFolder) {
    return JSON.parse(readFileSync(join(cacheFolder, "cache.json"), "utf8"));
  }

  async function inWorkspace(root, action) {
    const prev = process.cwd();
    try {
      process.chdir(root);
      return await action();
    } finally {
      process.chdir(prev);
    }
  }

  async function runCruise(
    root,
    {
      cacheFolder,
      ruleSet = { forbidden: config.forbidden },
      extraOptions = {},
      useRepoOptions = true,
      targets = ["packages", "apps/desktop/src"],
    } = {},
  ) {
    return inWorkspace(root, async () => {
      const hasTsConfig = existsSync(join(root, "tsconfig.base.json"));
      const repoOptions = useRepoOptions
        ? {
            exclude: config.options.exclude,
            doNotFollow: config.options.doNotFollow,
            ...(hasTsConfig ? { tsConfig: { fileName: "tsconfig.base.json" } } : {}),
          }
        : {};
      const transpileOptions =
        extraOptions.transpileOptions !== undefined
          ? extraOptions.transpileOptions
          : hasTsConfig
            ? { tsConfig: extractTSConfig(join(root, "tsconfig.base.json")) }
            : undefined;
      const { transpileOptions: _ignoredTranspile, ...cruiseExtraOptions } = extraOptions;
      const origGetIncremental = Cache.prototype.getIncrementalExtractionContext;
      let usedIncremental = false;
      let reusedCount = 0;
      Cache.prototype.getIncrementalExtractionContext = function (...args) {
        const ctx = origGetIncremental.apply(this, args);
        if (!ctx) return ctx;
        usedIncremental = true;
        const origGetReusable = ctx.getReusableModule.bind(ctx);
        return {
          ...ctx,
          getReusableModule(fileName, cruiseOptions) {
            const reused = origGetReusable(fileName, cruiseOptions);
            if (reused) reusedCount += 1;
            return reused;
          },
        };
      };
      let output;
      try {
        ({ output } = await cruise(
          targets,
          {
            validate: true,
            ruleSet,
            outputType: "json",
            ...repoOptions,
            ...(cacheFolder ? { cache: { folder: cacheFolder, strategy: "content" } } : {}),
            ...cruiseExtraOptions,
          },
          undefined,
          transpileOptions,
        ));
      } finally {
        Cache.prototype.getIncrementalExtractionContext = origGetIncremental;
      }
      const result = typeof output === "string" ? JSON.parse(output) : output;
      const visitedCount = result.modules.filter(
        (m) => !m.couldNotResolve && !m.coreModule && !m.matchesDoNotFollow,
      ).length;
      return {
        result,
        stats: {
          usedIncremental,
          reusedCount,
          extractedCount: Math.max(0, visitedCount - reusedCount),
        },
      };
    });
  }

  function violationSignature(cruiseResult) {
    return cruiseResult.summary.violations
      .map((v) => `${v.rule.name}|${v.from}|${v.to}`)
      .sort();
  }

  function dependencySignature(cruiseResult) {
    return cruiseResult.modules
      .map((m) => ({
        source: m.source,
        deps: (m.dependencies ?? [])
          .map((d) => `${d.module}->${d.resolved}|${Boolean(d.couldNotResolve)}`)
          .sort(),
      }))
      .sort((a, b) => a.source.localeCompare(b.source));
  }

  it("reuses unchanged modules incrementally and matches cold cruise across edits, transitive violations, cycles, shadows, deletions, and rule updates", async () => {
    const root = createWorkspace({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
      }),
      "packages/shared/src/bridge.ts": "export const value = 1;\n",
      "packages/shared/src/cycle-a.ts": "import { b } from './cycle-b';\nexport const a = b + 1;\n",
      "packages/shared/src/cycle-b.ts": "export const b = 1;\n",
      "apps/desktop/src/main/secret.ts": "export const secret = 42;\n",
      "apps/desktop/src/renderer/app.ts": "import { value } from '../../../../packages/shared/src/bridge';\nimport { helper } from './helper';\nexport const app = value + helper;\n",
      "apps/desktop/src/renderer/helper/index.ts": "export const helper = 2;\n",
    });
    const cacheFolder = join(root, ".depcruise-cache");

    // 1. Seed clean cache (cold run)
    const seeded = await runCruise(root, { cacheFolder });
    expect(violationSignature(seeded.result)).toEqual([]);
    expect(seeded.stats).toMatchObject({ usedIncremental: false, reusedCount: 0, extractedCount: 6 });
    const initialDigest = readCache(cacheFolder).revisionData.resolutionDigest;
    expect(typeof initialDigest).toBe("string");
    expect(initialDigest.length).toBeGreaterThan(0);

    // 2. Transitive reachable violation via editing ONLY the middle shared file
    writeSource(
      root,
      "packages/shared/src/bridge.ts",
      "import { secret } from '../../../apps/desktop/src/main/secret';\nexport const value = secret;\n",
    );
    const incTransitive = await runCruise(root, { cacheFolder });
    expect(incTransitive.stats).toMatchObject({ usedIncremental: true, reusedCount: 5, extractedCount: 1 });
    expect(readCache(cacheFolder).revisionData.resolutionDigest).toBe(initialDigest);
    const coldTransitive = await runCruise(root);
    expect(violationSignature(incTransitive.result)).toEqual(violationSignature(coldTransitive.result));
    expect(violationSignature(incTransitive.result)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/app.ts|apps/desktop/src/main/secret.ts",
    );
    expect(violationSignature(incTransitive.result)).toContain(
      "shared-is-a-leaf|packages/shared/src/bridge.ts|apps/desktop/src/main/secret.ts",
    );

    // 3. Revert middle file -> returns clean with incremental reuse
    writeSource(root, "packages/shared/src/bridge.ts", "export const value = 1;\n");
    const incReverted = await runCruise(root, { cacheFolder });
    expect(incReverted.stats).toMatchObject({ usedIncremental: true, reusedCount: 5, extractedCount: 1 });
    expect(violationSignature(incReverted.result)).toEqual([]);

    // 4. Introduce a circular dependency by editing 1 file
    writeSource(
      root,
      "packages/shared/src/cycle-b.ts",
      "import { a } from './cycle-a';\nexport const b = a + 1;\n",
    );
    const incCycle = await runCruise(root, { cacheFolder });
    expect(incCycle.stats).toMatchObject({ usedIncremental: true, reusedCount: 5, extractedCount: 1 });
    const coldCycle = await runCruise(root);
    expect(violationSignature(incCycle.result)).toEqual(violationSignature(coldCycle.result));
    expect(violationSignature(incCycle.result).some((sig) => sig.startsWith("no-circular|"))).toBe(true);

    // Fix cycle
    writeSource(root, "packages/shared/src/cycle-b.ts", "export const b = 1;\n");
    const incCycleFixed = await runCruise(root, { cacheFolder });
    expect(incCycleFixed.stats).toMatchObject({ usedIncremental: true, reusedCount: 5, extractedCount: 1 });
    expect(violationSignature(incCycleFixed.result)).toEqual([]);

    // 5. Add a new file that shadows `./helper` (`helper/index.ts` -> `helper.ts`)
    //    and introduces a forbidden import from the unchanged `app.ts`
    writeSource(
      root,
      "apps/desktop/src/renderer/helper.ts",
      "import { secret } from '../main/secret';\nexport const helper = secret;\n",
    );
    const incShadow = await runCruise(root, { cacheFolder });
    expect(incShadow.stats.usedIncremental).toBe(true);
    expect(incShadow.stats.reusedCount).toBe(5);
    expect(incShadow.stats.extractedCount).toBe(2);
    const coldShadow = await runCruise(root);
    expect(violationSignature(incShadow.result)).toEqual(violationSignature(coldShadow.result));
    expect(violationSignature(incShadow.result)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/app.ts|apps/desktop/src/main/secret.ts",
    );

    // 6. Delete the shadowing file -> unchanged `app.ts` resolves back to clean `helper/index.ts`
    unlinkSync(join(root, "apps/desktop/src/renderer/helper.ts"));
    const incDeleted = await runCruise(root, { cacheFolder });
    expect(incDeleted.stats).toMatchObject({ usedIncremental: true, reusedCount: 5, extractedCount: 1 });
    const coldDeleted = await runCruise(root);
    expect(violationSignature(incDeleted.result)).toEqual(violationSignature(coldDeleted.result));
    expect(violationSignature(incDeleted.result)).toEqual([]);

    // 6b. Previously unresolved relative import resolves once the target file is added
    writeSource(
      root,
      "apps/desktop/src/renderer/lazy-consumer.ts",
      "import { added } from './later-added';\nexport const consumed = added;\n",
    );
    const incUnresolved = await runCruise(root, { cacheFolder });
    expect(incUnresolved.stats.usedIncremental).toBe(true);
    expect(incUnresolved.stats.reusedCount).toBe(6);
    expect(violationSignature(incUnresolved.result)).toEqual([]);

    writeSource(
      root,
      "apps/desktop/src/renderer/later-added.ts",
      "import { secret } from '../main/secret';\nexport const added = secret;\n",
    );
    const incResolvedAdded = await runCruise(root, { cacheFolder });
    expect(incResolvedAdded.stats.usedIncremental).toBe(true);
    expect(incResolvedAdded.stats.reusedCount).toBe(6);
    expect(incResolvedAdded.stats.extractedCount).toBe(2);
    const coldResolvedAdded = await runCruise(root);
    expect(violationSignature(incResolvedAdded.result)).toEqual(violationSignature(coldResolvedAdded.result));
    expect(violationSignature(incResolvedAdded.result)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/lazy-consumer.ts|apps/desktop/src/main/secret.ts",
    );
    unlinkSync(join(root, "apps/desktop/src/renderer/later-added.ts"));
    unlinkSync(join(root, "apps/desktop/src/renderer/lazy-consumer.ts"));
    expect(violationSignature((await runCruise(root, { cacheFolder })).result)).toEqual([]);

    // 7. Changing ruleSet (without changing extraction options) invalidates full cache hit
    //    yet reuses all 6 extracted modules and reports the new rule violation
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
    expect(incRuleChange.stats).toMatchObject({ usedIncremental: true, reusedCount: 6, extractedCount: 0 });
    const coldRuleChange = await runCruise(root, { ruleSet: customRuleSet });
    expect(violationSignature(incRuleChange.result)).toEqual(violationSignature(coldRuleChange.result));
    expect(violationSignature(incRuleChange.result)).toContain(
      "no-renderer-to-helper-index|apps/desktop/src/renderer/app.ts|apps/desktop/src/renderer/helper/index.ts",
    );
  });

  it("falls back to full extraction when extraction-affecting rules or options change (license/deprecation, exclude, doNotFollow, includeOnly, focus)", async () => {
    const root = createWorkspace({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "packages/shared/src/a.ts": "export const a = 1;\n",
      "packages/shared/src/b.ts": "import { a } from './a';\nexport const b = a + 1;\n",
      "apps/desktop/src/renderer/c.ts": "import { b } from '../../../../packages/shared/src/b';\nexport const c = b + 1;\n",
    });
    const cacheFolder = join(root, ".depcruise-cache");

    // Seed cache with default options
    const seeded = await runCruise(root, { cacheFolder });
    expect(seeded.stats.usedIncremental).toBe(false);

    // Adding a license rule changes resolveLicenses -> must fall back to full extraction
    const licenseRuleSet = {
      forbidden: [
        ...config.forbidden,
        {
          name: "no-gpl",
          severity: "error",
          from: {},
          to: { license: "GPL" },
        },
      ],
    };
    const withLicense = await runCruise(root, { cacheFolder, ruleSet: licenseRuleSet });
    expect(withLicense.stats.usedIncremental).toBe(false);
    expect(withLicense.stats.extractedCount).toBe(3);

    // Re-seed clean cache, then tighten exclude -> must reject incremental reuse
    await runCruise(root, { cacheFolder });
    const tightenedExclude = await runCruise(root, {
      cacheFolder,
      extraOptions: { exclude: { path: "(?:^|/)a\\.ts$" } },
    });
    expect(tightenedExclude.stats.usedIncremental).toBe(false);
    const coldTightenedExclude = await runCruise(root, {
      extraOptions: { exclude: { path: "(?:^|/)a\\.ts$" } },
    });
    expect(dependencySignature(tightenedExclude.result)).toEqual(
      dependencySignature(coldTightenedExclude.result),
    );

    // Re-seed clean cache, then tighten doNotFollow -> must reject incremental reuse
    await runCruise(root, { cacheFolder });
    const tightenedDoNotFollow = await runCruise(root, {
      cacheFolder,
      extraOptions: { doNotFollow: { path: "^packages/shared/" } },
    });
    expect(tightenedDoNotFollow.stats.usedIncremental).toBe(false);

    // Cache written with `focus` must NOT be incrementally reused on an unfocused run
    const focused = await runCruise(root, {
      cacheFolder,
      extraOptions: { focus: { path: "^packages/shared/src/a\\.ts$" } },
    });
    expect(focused.stats.usedIncremental).toBe(false);
    const afterFocus = await runCruise(root, { cacheFolder });
    expect(afterFocus.stats.usedIncremental).toBe(false);
    const coldUnfocused = await runCruise(root);
    expect(dependencySignature(afterFocus.result)).toEqual(dependencySignature(coldUnfocused.result));
  });

  it("invalidates unchanged importers on trailing-slash directory adds, path-alias adds, added .json files, and out-of-root adds", async () => {
    const root = createWorkspace({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          baseUrl: ".",
          paths: {
            "@alias/*": ["packages/shared/src/*"],
          },
        },
      }),
      "packages/shared/src/untouched.ts": "export const untouched = 1;\n",
      "apps/desktop/src/main/secret.ts": "export const secret = 42;\n",
      "apps/desktop/src/renderer/trailing.ts":
        "import { s } from './sub/';\nexport const t = s;\n",
      "apps/desktop/src/renderer/aliased.ts":
        "import { x } from '@alias/late';\nexport const a = x;\n",
      "apps/desktop/src/renderer/json-user.ts":
        "import data from './data.json';\nexport const j = data;\n",
      "apps/desktop/src/renderer/out-of-root-user.ts":
        "import { ext } from '../../../../external/late-lib';\nexport const o = ext;\n",
    });
    const cacheFolder = join(root, ".depcruise-cache");

    // Seed cache under default repo options (no extraExtensionsToScan)
    const seeded = await runCruise(root, { cacheFolder });
    expect(seeded.stats.usedIncremental).toBe(false);

    // Unchanged run must serve directly from full cache (cache.json inside workspace must not self-invalidate)
    const warmHit = await runCruise(root, { cacheFolder });
    expect(warmHit.stats.usedIncremental).toBe(false);
    expect(warmHit.stats.reusedCount).toBe(0);

    // 1. Add trailing-slash target `./sub/index.ts`
    writeSource(
      root,
      "apps/desktop/src/renderer/sub/index.ts",
      "export const s = 1;\n",
    );
    const incTrailing = await runCruise(root, { cacheFolder });
    expect(incTrailing.stats.usedIncremental).toBe(true);
    expect(incTrailing.stats.reusedCount).toBeGreaterThan(0);
    const coldTrailing = await runCruise(root);
    expect(dependencySignature(incTrailing.result)).toEqual(dependencySignature(coldTrailing.result));

    // 2. Add workspace/tsconfig path-alias target `packages/shared/src/late.ts`
    writeSource(
      root,
      "packages/shared/src/late.ts",
      "import { secret } from '../../../apps/desktop/src/main/secret';\nexport const x = secret;\n",
    );
    const incAlias = await runCruise(root, { cacheFolder });
    expect(incAlias.stats.usedIncremental).toBe(true);
    expect(incAlias.stats.reusedCount).toBeGreaterThan(0);
    const coldAlias = await runCruise(root);
    expect(dependencySignature(incAlias.result)).toEqual(dependencySignature(coldAlias.result));
    expect(violationSignature(incAlias.result)).toEqual(violationSignature(coldAlias.result));
    expect(violationSignature(incAlias.result)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/aliased.ts|apps/desktop/src/main/secret.ts",
    );

    // 3. Add non-scannable `.json` file `apps/desktop/src/renderer/data.json` under default repo config
    writeSource(root, "apps/desktop/src/renderer/data.json", JSON.stringify({ ok: true }));
    const incJson = await runCruise(root, { cacheFolder });
    expect(incJson.stats.usedIncremental).toBe(true);
    expect(incJson.stats.reusedCount).toBeGreaterThan(0);
    const coldJson = await runCruise(root);
    expect(dependencySignature(incJson.result)).toEqual(dependencySignature(coldJson.result));

    // 4. Add out-of-root target `external/late-lib.ts` (outside cruised `packages/` and `apps/desktop/src/`)
    writeSource(
      root,
      "external/late-lib.ts",
      "import { secret } from '../apps/desktop/src/main/secret';\nexport const ext = secret;\n",
    );
    const incOutOfRoot = await runCruise(root, { cacheFolder });
    expect(incOutOfRoot.stats.usedIncremental).toBe(true);
    expect(incOutOfRoot.stats.reusedCount).toBeGreaterThan(0);
    const coldOutOfRoot = await runCruise(root);
    expect(dependencySignature(incOutOfRoot.result)).toEqual(dependencySignature(coldOutOfRoot.result));
    expect(violationSignature(incOutOfRoot.result)).toEqual(violationSignature(coldOutOfRoot.result));
    expect(violationSignature(incOutOfRoot.result)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/out-of-root-user.ts|apps/desktop/src/main/secret.ts",
    );
  });

  it("invalidates unchanged importers when an added file shadows a directory resolved via non-index package.json main", async () => {
    const root = createWorkspace({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
      }),
      "packages/shared/src/untouched.ts": "export const untouched = 1;\n",
      "apps/desktop/src/main/secret.ts": "export const secret = 42;\n",
      "apps/desktop/src/renderer/custom-dir/package.json":
        JSON.stringify({ name: "custom-dir", main: "./entry.ts" }),
      "apps/desktop/src/renderer/custom-dir/entry.ts":
        "export const helper = 2;\n",
      "apps/desktop/src/renderer/custom-dir-user.ts":
        "import { helper } from './custom-dir';\nexport const h = helper;\n",
    });
    const cacheFolder = join(root, ".depcruise-cache");

    const seeded = await runCruise(root, { cacheFolder });
    expect(seeded.stats.usedIncremental).toBe(false);
    expect(violationSignature(seeded.result)).toEqual([]);

    // Adding `custom-dir.ts` shadows `./custom-dir` (which previously resolved to `custom-dir/entry.ts`)
    writeSource(
      root,
      "apps/desktop/src/renderer/custom-dir.ts",
      "import { secret } from '../main/secret';\nexport const helper = secret;\n",
    );
    const incShadow = await runCruise(root, { cacheFolder });
    expect(incShadow.stats.usedIncremental).toBe(true);
    expect(incShadow.stats.reusedCount).toBeGreaterThan(0);
    const coldShadow = await runCruise(root);
    expect(dependencySignature(incShadow.result)).toEqual(dependencySignature(coldShadow.result));
    expect(violationSignature(incShadow.result)).toEqual(violationSignature(coldShadow.result));
    expect(violationSignature(incShadow.result)).toContain(
      "desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/custom-dir-user.ts|apps/desktop/src/main/secret.ts",
    );
  });

  it("hashes absolute rulesFile paths with baseDir and distinguishes programmatic ruleSet digests", async () => {
    const root = createWorkspace({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "packages/shared/src/a.ts": "import { b } from './b';\nexport const a = b;\n",
      "packages/shared/src/b.ts": "export const b = 1;\n",
    });
    const rulesFileAbs = join(root, "custom-rules.cjs");
    writeFileSync(rulesFileAbs, "module.exports = { forbidden: [] };\n");
    const cacheFolder = join(root, ".depcruise-cache");

    // 1. Absolute rulesFile path with explicit baseDir must hash the real file, not "file not found"
    await runCruise(root, {
      cacheFolder,
      ruleSet: { forbidden: [] },
      useRepoOptions: false,
      targets: ["packages"],
      extraOptions: { baseDir: root, rulesFile: rulesFileAbs },
    });
    const digestBefore = readCache(cacheFolder).revisionData.ruleSetDigest;

    writeFileSync(rulesFileAbs, "module.exports = { forbidden: [/* updated */] };\n");
    await runCruise(root, {
      cacheFolder,
      ruleSet: { forbidden: [] },
      useRepoOptions: false,
      targets: ["packages"],
      extraOptions: { baseDir: root, rulesFile: rulesFileAbs },
    });
    const digestAfter = readCache(cacheFolder).revisionData.ruleSetDigest;
    expect(digestAfter).not.toBe(digestBefore);

    // 2. Distinct pattern strings in programmatic ruleSet must produce distinct ruleSetDigests
    const cacheA = new Cache("content", false);
    const cachedStub = {
      modules: [],
      summary: {
        error: 0,
        warn: 0,
        info: 0,
        ignore: 0,
        totalCruised: 0,
        violations: [],
        optionsUsed: {
          args: "packages",
          cache: { folder: cacheFolder, strategy: "content" },
        },
      },
      revisionData: {
        cacheFormatVersion: 18.5,
        SHA1: "unknown-in-content-cache-strategy",
        changes: [],
      },
    };
    const optsRuleA = {
      args: "packages",
      baseDir: root,
      cache: { folder: cacheFolder, strategy: "content" },
      exclude: {},
      extraExtensionsToScan: [],
      ruleSet: {
        forbidden: [
          {
            name: "regex-check",
            severity: "error",
            from: { path: "packages/shared/src/a\\.ts$" },
            to: { path: "packages/shared/src/nonexistent\\.ts$" },
          },
        ],
      },
    };
    const optsRuleB = {
      ...optsRuleA,
      ruleSet: {
        forbidden: [
          {
            name: "regex-check",
            severity: "error",
            from: { path: "packages/shared/src/a\\.ts$" },
            to: { path: "packages/shared/src/b\\.ts$" },
          },
        ],
      },
    };
    // The content scan resolves the relative "packages" argument from cwd.
    await inWorkspace(root, async () => {
      await cacheA.canServeFromCache(optsRuleA, cachedStub);
      await cacheA.write(cacheFolder, {
        ...cachedStub,
        summary: { ...cachedStub.summary, optionsUsed: optsRuleA },
      });
      const savedA = await cacheA.read(cacheFolder);
      expect(savedA.revisionData.changes.map((change) => change.name).sort()).toEqual([
        "custom-rules.cjs",
        "package.json",
        "packages/shared/src/a.ts",
        "packages/shared/src/b.ts",
      ]);

      const cacheB = new Cache("content", false);
      const hitWithDifferentRule = await cacheB.canServeFromCache(optsRuleB, savedA);
      expect(hitWithDifferentRule).toBe(false);
      await cacheB.write(cacheFolder, {
        ...cachedStub,
        summary: { ...cachedStub.summary, optionsUsed: optsRuleB },
      });
      const savedB = await cacheB.read(cacheFolder);
      expect(savedB.revisionData.ruleSetDigest).not.toBe(savedA.revisionData.ruleSetDigest);
    });
  });

  it("handles PR #1137 edge cases: symlinked config files, non-serializable transpileOptions, active vs ignored license rules, and query-suffixed unresolved imports", async () => {
    const root = createWorkspace({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
      }),
      "shared-pkg.json": JSON.stringify({ name: "@fixture/shared", main: "./src/a.ts" }),
      "packages/shared/src/a.ts": "export const a = 1;\n",
      "apps/desktop/src/renderer/query-user.ts": "import raw from './later-raw?raw';\nexport const q = raw;\n",
    });
    // Symlink a nested package.json NOT passed via explicit tsConfig or transpileOptions,
    // so only collectResolutionFiles()'s symlink branch can discover and hash it.
    symlinkSync(join(root, "shared-pkg.json"), join(root, "packages/shared/package.json"));
    const cacheFolder = join(root, ".depcruise-cache");

    // 1. Seed cache with symlinked nested package.json
    const seeded = await runCruise(root, { cacheFolder });
    expect(seeded.stats.usedIncremental).toBe(false);
    const digestBefore = readCache(cacheFolder).revisionData.resolutionDigest;
    expect(typeof digestBefore).toBe("string");

    // Mutate symlink target -> resolutionDigest must change and force full extraction
    writeSource(
      root,
      "shared-pkg.json",
      JSON.stringify({ name: "@fixture/shared", main: "./src/a.ts", exports: { ".": "./src/a.ts" } }),
    );
    const afterSymlinkEdit = await runCruise(root, { cacheFolder });
    expect(afterSymlinkEdit.stats.usedIncremental).toBe(false);
    expect(readCache(cacheFolder).revisionData.resolutionDigest).not.toBe(digestBefore);

    // 2. Query-suffixed unresolved relative import invalidates importer when target file is added
    writeSource(root, "apps/desktop/src/renderer/later-raw.ts", "export default 'ok';\n");
    const incQuery = await runCruise(root, { cacheFolder });
    expect(incQuery.stats.usedIncremental).toBe(true);
    expect(incQuery.stats.reusedCount).toBeGreaterThan(0);
    const coldQuery = await runCruise(root);
    expect(dependencySignature(incQuery.result)).toEqual(dependencySignature(coldQuery.result));

    // 3. Ignored license rule does not flip resolveLicenses; enabling it does
    const ignoredLicenseRuleSet = {
      forbidden: [
        ...config.forbidden,
        { name: "ignored-gpl", severity: "ignore", from: {}, to: { license: "GPL" } },
      ],
    };
    const withIgnoredLicense = await runCruise(root, { cacheFolder, ruleSet: ignoredLicenseRuleSet });
    expect(withIgnoredLicense.stats.usedIncremental).toBe(true);

    const activeLicenseRuleSet = {
      forbidden: [
        ...config.forbidden,
        { name: "active-gpl", severity: "error", from: {}, to: { license: "GPL" } },
      ],
    };
    const withActiveLicense = await runCruise(root, { cacheFolder, ruleSet: activeLicenseRuleSet });
    expect(withActiveLicense.stats.usedIncremental).toBe(false);

    // 4. Non-serializable transpileOptions yields resolutionDigest: null and falls back safely
    await runCruise(root, { cacheFolder });
    const withNonSerializable = await runCruise(root, {
      cacheFolder,
      extraOptions: {
        transpileOptions: { babelConfig: { plugins: [() => ({})] } },
      },
    });
    expect(withNonSerializable.stats.usedIncremental).toBe(false);
    expect(readCache(cacheFolder).revisionData.resolutionDigest).toBeNull();
  });
});
