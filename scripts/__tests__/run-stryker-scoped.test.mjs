import { describe, expect, it, vi } from "vitest";
import {
  assertSpawnSucceeded,
  buildGitDiffArgs,
  isMutableProductionTsPath,
  parseUnifiedDiffMutationRanges,
  resolveDefaultTestFiles,
  resolveDiffTarget,
  resolveRunInputs,
  stripLineRange,
  toPosixRelative,
  validateDiffBase,
} from "../run-stryker-scoped.mjs";

describe("run-stryker-scoped helpers", () => {
  it("filters diff paths strictly to mutable production TypeScript files", () => {
    expect(isMutableProductionTsPath("apps/desktop/src/main/transcript-images.ts")).toBe(true);
    expect(isMutableProductionTsPath("packages/shared/src/contracts/rbac.ts")).toBe(true);
    expect(isMutableProductionTsPath("apps/desktop/src/main/__tests__/foo.test.ts")).toBe(false);
    expect(isMutableProductionTsPath("apps/desktop/src/renderer/src/App.test.tsx")).toBe(false);
    expect(isMutableProductionTsPath("apps/desktop/e2e/smoke.spec.ts")).toBe(false);
    expect(isMutableProductionTsPath("docs/eval-stryker-and-z3/REPORT.md")).toBe(false);
    expect(isMutableProductionTsPath("packages/shared/src/types.d.ts")).toBe(false);
  });

  it("extracts exact Stryker line ranges from unified-0 git diff hunks and skips pure deletions", () => {
    const diff = [
      "diff --git a/apps/desktop/src/main/transcript-images.ts b/apps/desktop/src/main/transcript-images.ts",
      "--- a/apps/desktop/src/main/transcript-images.ts",
      "+++ b/apps/desktop/src/main/transcript-images.ts",
      "@@ -520,0 +521,3 @@ export function sanitize() {",
      "+  line1;",
      "+  line2;",
      "+  line3;",
      "@@ -800,2 +803,0 @@",
      "-  removed1;",
      "-  removed2;",
      "@@ -823 +824 @@",
      "+  singleLine;",
      "diff --git a/apps/desktop/src/main/__tests__/transcript-image-protocol.test.ts b/apps/desktop/src/main/__tests__/transcript-image-protocol.test.ts",
      "--- a/apps/desktop/src/main/__tests__/transcript-image-protocol.test.ts",
      "+++ b/apps/desktop/src/main/__tests__/transcript-image-protocol.test.ts",
      "@@ -10,0 +11,2 @@",
      "+  test1;",
      "+  test2;",
    ].join("\n");

    expect(parseUnifiedDiffMutationRanges(diff)).toEqual([
      "apps/desktop/src/main/transcript-images.ts:521-523",
      "apps/desktop/src/main/transcript-images.ts:824-824",
    ]);
  });

  it("strips line ranges and resolves default boundary-mapper test presets", () => {
    expect(stripLineRange("apps/desktop/src/main/transcript-images.ts:516-571")).toBe(
      "apps/desktop/src/main/transcript-images.ts",
    );
    expect(stripLineRange("apps/desktop/src/main/federation/federation-event-stream.ts")).toBe(
      "apps/desktop/src/main/federation/federation-event-stream.ts",
    );

    const tests = resolveDefaultTestFiles([
      "apps/desktop/src/main/federation/federation-event-stream.ts:59-121",
    ]);
    expect(tests).toContain("apps/desktop/src/main/__tests__/federation-event-stream.test.ts");
    expect(tests).toContain("apps/desktop/src/main/__tests__/boundary-contracts.property.test.ts");
  });

  it("resolves merge-base for single refs, preserves explicit ranges, rejects leading-dash refs, and isolates git diff flags", () => {
    expect(() => validateDiffBase("--output=/tmp/x")).toThrow(/Invalid --diff ref/);
    expect(() => validateDiffBase("   ")).toThrow(/Invalid --diff ref/);

    const runGit = vi.fn((args) => {
      if (args[0] === "merge-base") return "deadbeef1234\n";
      return "";
    });
    expect(resolveDiffTarget("origin/main", runGit)).toBe("deadbeef1234");
    expect(runGit).toHaveBeenCalledWith(["merge-base", "origin/main", "HEAD"]);

    runGit.mockClear();
    expect(resolveDiffTarget("origin/main...HEAD", runGit)).toBe("origin/main...HEAD");
    expect(runGit).not.toHaveBeenCalled();

    expect(buildGitDiffArgs("deadbeef1234")).toEqual([
      "-c",
      "core.quotepath=false",
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "deadbeef1234",
      "--",
    ]);
  });

  it("validates targets and testFiles before installation and surfaces spawn errors and signals", () => {
    expect(() => resolveRunInputs({ mutate: [], testFiles: [], diffBase: undefined })).toThrow(
      /No mutation targets selected/,
    );
    expect(() => resolveRunInputs({
      mutate: ["packages/shared/src/unknown-module.ts"],
      testFiles: [],
      diffBase: undefined,
    })).toThrow(/No --testFiles provided/);

    expect(() => assertSpawnSucceeded({ error: new Error("ENOENT"), status: null, signal: null }, "npm")).toThrow(
      /failed to spawn: ENOENT/,
    );
    expect(() => assertSpawnSucceeded({ error: undefined, status: null, signal: "SIGTERM" }, "npm")).toThrow(
      /terminated by signal SIGTERM/,
    );
    expect(() => assertSpawnSucceeded({ error: undefined, status: 2, signal: null }, "npm")).toThrow(
      /exited with code 2/,
    );
    expect(() => assertSpawnSucceeded({ error: undefined, status: 0, signal: null }, "npm")).not.toThrow();
    expect(toPosixRelative("/repo/a/b/c.js", "/repo")).toBe("a/b/c.js");
  });
});
