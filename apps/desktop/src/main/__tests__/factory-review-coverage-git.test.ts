import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FactoryReviewCoverageRuntime } from "../factory/factory-review-coverage-runtime";
import { analyzeFactoryReviewStaleness, readReviewCoverageDelta } from "../factory/factory-review-staleness";

it("attributes workflow changes to the PR patch, never to target drift or missing history", async () => {
  const root = mkdtempSync(join(tmpdir(), "coverage-"));
  const projectDir = join(root, "repo");
  const workflow = ".github/workflows/ci.yml";
  const config = join(root, "gitconfig");
  const git = (...args: string[]) => execFileSync("git", ["-C", projectDir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: config },
  }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(projectDir, name), content + "\n");
    git("add", ".");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  try {
    mkdirSync(join(projectDir, ".github/workflows"), { recursive: true });
    writeFileSync(config, "[user]\nname = Test\nemail = test@example.com\n");
    git("init", "-q", "-b", "main");
    commit({ [workflow]: "old" });
    git("checkout", "-qb", "feature");
    const anchorSha = commit({ "app.ts": "original" });
    git("checkout", "-q", "main");
    const baseSha = commit({ [workflow]: "new" });
    git("checkout", "-qb", "rebased");
    const equal = commit({ "app.ts": "original" });
    const one = commit({ "app.ts": "fixed" });
    const two = commit({ "app.test.ts": "regression" });
    const real = commit({ [workflow]: "PR edit" });
    const runtime = new FactoryReviewCoverageRuntime({ operatorRequiresExactHead: () => false });
    const evaluate = (currentHead: string, base: string) => runtime.evaluate({
      projectDir, currentHead, baseSha: base, prKey: "example#1", threads: [],
      anchor: { reviewId: "r", reviewedHead: anchorSha, settled: true, openFindings: 0, findings: [], createdAt: 1 },
    });
    expect(git("diff", "--name-only", anchorSha, one)).toContain(workflow);
    expect((await evaluate(equal, baseSha)).reasonCode).toBe("rebase_only");
    const delta = (currentHeadSha: string) => readReviewCoverageDelta({ projectDir, anchorSha, currentHeadSha, baseSha });
    expect((await delta(one)).files.map((file) => file.path)).toEqual(["app.ts"]);
    expect((await delta(two)).files.map((file) => file.path).sort()).toEqual(["app.test.ts", "app.ts"]);
    expect((await evaluate(real, baseSha)).reasonCode).toBe("policy_path");
    const binary = commit({ "asset.bin": "\0first", "feature.ts": "unchanged" });
    const replacement = commit({ "asset.bin": "\0second", "feature.ts": "unchanged" });
    const changed = await analyzeFactoryReviewStaleness({
      projectDir, reviewedHeadSha: binary, currentHeadSha: replacement, baseSha,
    });
    expect.soft(changed.changedFilesSinceReview.logicFiles).toEqual(["asset.bin"]);
    const docs = commit({ "guide.md": "doc" });
    const docsOnly = await readReviewCoverageDelta({
      projectDir, anchorSha: replacement, currentHeadSha: docs, baseSha,
    });
    expect.soft(docsOnly.files.map((file) => file.path)).toEqual(["guide.md"]);
    const missing = "f".repeat(40);
    expect.soft((await evaluate(one, missing)).reasonCode).toBe("diff_unavailable");
    expect.soft((await analyzeFactoryReviewStaleness({
      projectDir, reviewedHeadSha: anchorSha, currentHeadSha: one, baseSha: missing,
    })).classification).toBe("unknown");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
