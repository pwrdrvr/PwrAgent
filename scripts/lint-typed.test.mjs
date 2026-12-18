import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { checkTypedSuppressions, typedLintFiles, typedSuppressionLines } from "./lint-typed.mjs";
import { syntaxLintPaths } from "./lint-syntax.mjs";
import { oxlintBin, tsgolintExecutable } from "./oxlint.mjs";
import workspaceConfig from "../vitest.workspace.mts";

const directories = [];
const fixtureProbes = new Map();

// The native typed backend takes ~0.2 s on Linux and ~0.3 s on Windows, but
// 0.1-17 s on loaded macOS runners (median 2.1 s across 193 probed runs, Oct 31
// to Nov 1 2026). That is real blocking work, not a hang. The child limit sits
// near twice the slowest observed run, so a real hang is killed and reported.
// The test limit adds headroom for fixture setup and the JSON assertions.
const NATIVE_TYPED_LINT_SPAWN_TIMEOUT_MS = 30_000;
const NATIVE_TYPED_LINT_TEST_TIMEOUT_MS = 40_000;

function runOxlint(root, args) {
  return spawnSync(process.execPath, [oxlintBin(), ...args], {
    cwd: root,
    encoding: "utf8",
    // Outside the repository oxlint finds tsgolint only through a
    // node_modules/.bin on PATH. Name the binary the prewarm already ran.
    env: { ...process.env, OXLINT_TSGOLINT_PATH: tsgolintExecutable() },
    timeout: NATIVE_TYPED_LINT_SPAWN_TIMEOUT_MS,
  });
}

// Write each boundary immediately: spawnSync blocks the worker, including its
// timers. A final test timeout alone cannot locate a slow native invocation.
function nativeLintProbe() {
  const started = performance.now();
  let previous = started;
  return (phase, details = {}) => {
    const now = performance.now();
    writeSync(2, `[native-typed-lint] ${JSON.stringify({
      phase,
      elapsedMs: Math.round(now - started),
      phaseMs: Math.round(now - previous),
      ...details,
    })}\n`);
    previous = now;
  };
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pwragent-native-lint-")));
  directories.push(root);
  writeFileSync(join(root, "oxlint.typed.json"), readFileSync("oxlint.typed.json"));
  return root;
}

function source(root, path, text) {
  const filename = join(root, path);
  mkdirSync(dirname(filename), { recursive: true });
  writeFileSync(filename, text);
  return filename;
}

afterEach(() => {
  for (const root of directories.splice(0)) {
    const probe = fixtureProbes.get(root);
    fixtureProbes.delete(root);
    probe?.("fixture-cleanup-start");
    try {
      rmSync(root, { recursive: true, force: true });
      probe?.("fixture-cleanup-complete");
    } catch (error) {
      probe?.("fixture-cleanup-error", { code: error.code });
      throw error;
    }
  }
});

describe("native typed lint correctness", () => {
  it("keeps the desktop source project roots equal to the typed lint targets", () => {
    const root = resolve("apps/desktop/src");
    const expected = typedLintFiles()
      .filter((file) => file.replaceAll("\\", "/").startsWith("apps/desktop/src/"))
      .map((file) => resolve(file));
    const compiler = resolve("node_modules/typescript-native/bin/tsc");
    const result = spawnSync(process.execPath, [compiler, "--project", root, "--showConfig"], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const actual = JSON.parse(result.stdout).files.map((file) => resolve(root, file));
    expect(actual.sort()).toEqual(expected.sort());
  });

  it.each([
    "// eslint-disable-next-line @typescript-eslint/unbound-method -- unsafe",
    "// oxlint-disable-line typescript/unbound-method",
    "/* eslint-disable unbound-method */",
    "/* oxlint-disable */",
    "/* eslint-disable no-console, @typescript-eslint/unbound-method */",
    "/* eslint @typescript-eslint/unbound-method: off */",
  ])("rejects a typed suppression independently of the linter: %s", (comment) => {
    expect(typedSuppressionLines("probe.ts", `${comment}\nexport const x = 1;`)).toEqual([1]);
  });

  it("allows syntax-only directives and ignores apparent directives in literals", () => {
    const source = [
      "// eslint-disable-next-line @typescript-eslint/no-explicit-any",
      "export const text = '// eslint-disable';",
      "export const template = `/* oxlint-disable unbound-method */`;",
      "export const regex = /eslint-disable/;",
    ].join("\n");
    expect(typedSuppressionLines("probe.ts", source)).toEqual([]);
  });

  it("covers production in every app and package, excluding test and generated files", () => {
    const root = fixture();
    const paths = [
      "apps/desktop/src/main/service.ts",
      "apps/another/src/view.tsx",
      "packages/shared/src/service.ts",
      "packages/messaging/providers/example/src/service.ts",
    ];
    for (const path of [...paths, "apps/desktop/e2e/spec.ts", "apps/desktop/src/__tests__/spec.ts",
      "packages/shared/src/service.test.ts", "packages/shared/src/__fixtures__/data.ts",
      "packages/shared/dist/generated.ts", "packages/shared/node_modules/dependency.ts"]) {
      source(root, path, "// eslint-disable\nexport const x = 1;");
    }
    expect(typedLintFiles(root).map((path) => path.replaceAll("\\", "/"))).toEqual([...paths].sort());
    expect(checkTypedSuppressions(root)).toHaveLength(paths.length);
  });

  it("runs the native typed backend and catches a lost receiver in the configured production scope", () => {
    const probe = nativeLintProbe();
    probe("fixture-setup-start", { pid: process.pid, node: process.version, platform: process.platform });
    const root = fixture();
    fixtureProbes.set(root, probe);
    source(root, "packages/shared/tsconfig.json", JSON.stringify({
      compilerOptions: { target: "ES2022", strict: true, types: [] }, include: ["src/**/*.ts"],
    }));
    const file = source(root, "packages/shared/src/service.ts", [
      "class Service { value = 1; read() { return this.value; } safe(this: void) { return 1; } }",
      "export const unsafe = new Service().read;",
      "export const safe = new Service().safe;",
    ].join("\n"));
    probe("fixture-setup-complete");
    probe("node-native-launch");
    const result = runOxlint(root, ["--config", join(root, "oxlint.typed.json"), "--format=json", file]);
    probe("node-native-complete", {
      pid: result.pid,
      status: result.status,
      signal: result.signal,
      error: result.error?.code,
      stdoutBytes: Buffer.byteLength(result.stdout ?? ""),
      stderrBytes: Buffer.byteLength(result.stderr ?? ""),
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    const diagnostics = JSON.parse(result.stdout).diagnostics;
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].code).toBe("typescript(unbound-method)");
    expect(diagnostics[0].labels[0].span.line).toBe(2);
    probe("assertions-complete");
  }, NATIVE_TYPED_LINT_TEST_TIMEOUT_MS);

  // The prewarm catches everything, so these are the two ways it could stop
  // working without failing anything: unregistered, or warming a missing file.
  it("prewarms the native typed backend once per run", () => {
    const project = workspaceConfig.test.projects.find((entry) => entry.test?.name === "desktop-main");
    expect(project.test.globalSetup).toContain("scripts/native-typed-lint-prewarm.mjs");
    expect(statSync(tsgolintExecutable()).isFile()).toBe(true);
  });

  it("preserves unused-binding exemptions and applies hook safety only to renderer files", () => {
    const root = fixture();
    const config = join(root, ".oxlintrc.json");
    writeFileSync(config, readFileSync(".oxlintrc.json"));
    mkdirSync(join(root, "packages"));
    source(root, "vitest.workspace.mts", "const unusedRoot = 1; export {};");
    source(root, "apps/desktop/src/renderer/probe.tsx", [
      'import { useEffect, useState } from "react";',
      "const unused = 1; const _ignored = 1; type _Ignored = string;",
      "export function Bad(enabled: boolean) { if (enabled) useEffect(() => {}); return null; }",
      "export function leading(_first: string, used: string) { return used; }",
    ].join("\n"));
    source(root, "apps/desktop/src/main/probe.ts", [
      'import { useEffect } from "react";',
      "export function Bad(enabled: boolean) { if (enabled) useEffect(() => {}); return null; }",
    ].join("\n"));
    const result = runOxlint(root, ["--config", config, "--format=json", ...syntaxLintPaths(root)]);
    expect(result.status).toBe(1);
    const diagnostics = JSON.parse(result.stdout).diagnostics;
    expect(diagnostics.filter((entry) => entry.code === "eslint(no-unused-vars)")).toHaveLength(3);
    expect(diagnostics.some((entry) => entry.filename === "vitest.workspace.mts")).toBe(true);
    const hooks = diagnostics.filter((entry) => entry.code === "react-hooks(rules-of-hooks)");
    expect(hooks).toHaveLength(1);
    expect(hooks[0].filename.replaceAll("\\", "/")).toContain("src/renderer/");
  });
});
