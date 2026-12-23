import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished, test } from "vitest";
import {
  assertProbePassed,
  buildBwrapArgs,
  buildDockerArgs,
  canonicalPath,
  defaultRunnerParent,
  ensureGitCleanPathCheck,
  hasCommand,
  resolveDeniedRoots,
  resolveIsolationBackend,
  stageIsolatedAntigravityHome,
  stageIsolatedCodexHome,
} from "../drivers/isolated-sandbox.mjs";
import {
  caseConcurrencyForIsolation,
  verifyIsolationWithSyntheticCanaries,
} from "../drivers/isolated-controller.mjs";
import { reviewedMergeBase } from "../drivers/review-range.mjs";
import { checkoutReviewSnapshot } from "../drivers/review-workspace.mjs";
import { bundleDriverWithStubs, shutdownStub } from "./support/stubbed-driver-bundle.mjs";

const driversDir = fileURLToPath(new URL("../drivers/", import.meta.url));
const runnerEntrySource = path.join(driversDir, "isolated-runner.ts");
const controllerScript = path.join(driversDir, "isolated-controller.mjs");

// The OS sandbox is part of what these tests prove, so a host without one skips them.
// macOS isolates codex with `codex sandbox`, and Vitest's PATH hides an installed codex,
// so the suite covers neon there; `pnpm eval:review:verify-isolation` covers codex.
const isolatedArms = [];
if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
  isolatedArms.push("neon");
  if (hasCommand("codex")) isolatedArms.push("codex");
} else if (process.platform === "linux" && hasCommand("bwrap")) {
  isolatedArms.push("neon", "codex");
}
const OS_ISOLATION_TIMEOUT_MS = 120_000;

function makeGit(cwd) {
  return (...args) => execFileSync("git", [
    "-C", cwd,
    "-c", "user.name=Synthetic",
    "-c", "user.email=synthetic@example.com",
    "-c", "commit.gpgsign=false",
    ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createSyntheticRepoWithCanaries(root, { withPreMergeBaseSideMerge = false } = {}) {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = makeGit(repo);
  git("init", "-q");

  fs.writeFileSync(path.join(repo, "example.txt"), "PRE_MERGE_BASE_CANARY\n");
  git("add", "example.txt");
  git("commit", "-qm", "pre-merge-base-canary");
  const preMergeBase = git("rev-parse", "HEAD");

  fs.writeFileSync(path.join(repo, "example.txt"), "common\n");
  git("commit", "-qam", "merge-base");
  const mergeBase = git("rev-parse", "HEAD");

  fs.writeFileSync(path.join(repo, "example.txt"), "common\nbase-only\n");
  git("commit", "-qam", "base-commit");
  const baseCommit = git("rev-parse", "HEAD");

  fs.writeFileSync(path.join(repo, "holdout-canary.json"), '{"secret":"FUTURE_MAIN_CANARY"}\n');
  git("add", "holdout-canary.json");
  git("commit", "-qm", "future-main-holdout");
  const futureMain = git("rev-parse", "HEAD");

  git("switch", "--quiet", "--detach", mergeBase);
  fs.writeFileSync(path.join(repo, "example.txt"), "common\nreviewed-head-line\n");
  git("commit", "-qam", "pr-head-1");
  let headCommit = git("rev-parse", "HEAD");

  if (withPreMergeBaseSideMerge) {
    // Exercise a merge commit inside mergeBase..head whose second parent is a
    // strict ancestor of mergeBase (so naive shallowing would disconnect head).
    git("merge", "--no-ff", "-q", "-m", "merge-old-ancestor", preMergeBase);
    headCommit = git("rev-parse", "HEAD");
  }

  git("checkout", "-q", "-b", "secret-canary-branch", headCommit);
  fs.writeFileSync(path.join(repo, "branch-canary.txt"), "UNRELATED_BRANCH_CANARY\n");
  git("add", "branch-canary.txt");
  git("commit", "-qm", "unrelated-branch-canary");
  const otherBranch = git("rev-parse", "HEAD");
  git("tag", "secret-canary-tag", futureMain);

  // Switch back to futureMain so HEAD of the source checkout holds future holdout files.
  git("switch", "--quiet", "--detach", futureMain);

  return { repo, git, preMergeBase, mergeBase, baseCommit, headCommit, futureMain, otherBranch };
}

test.each([false, true])("minimal Git snapshot strips forbidden object history, reflogs, and blocks all remotes (side merge: %s)", async (withPreMergeBaseSideMerge) => {
  const tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "iso-git-")));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fixture = createSyntheticRepoWithCanaries(tmp, { withPreMergeBaseSideMerge });
  const wsParent = path.join(tmp, "staged");
  fs.mkdirSync(wsParent, { recursive: true });
  const ws = await checkoutReviewSnapshot({
    source: fixture.repo,
    parent: wsParent,
    name: "cell",
    base: fixture.baseCommit,
    head: fixture.headCommit,
    mergeBase: fixture.mergeBase,
    blockRemotes: true,
  });

  const wsGit = makeGit(ws);
  assert.equal(wsGit("rev-parse", "HEAD"), fixture.headCommit);
  assert.equal(reviewedMergeBase(ws, fixture.baseCommit, fixture.headCommit), fixture.mergeBase);
  assert.equal(
    wsGit("diff", fixture.mergeBase, fixture.headCommit),
    fixture.git("diff", fixture.mergeBase, fixture.headCommit),
  );
  ensureGitCleanPathCheck(ws, [tmp, fixture.repo]);

  // Future main and unrelated branch commits must never exist in the object store.
  for (const forbidden of [fixture.futureMain, fixture.otherBranch]) {
    const res = spawnSync("git", ["-C", ws, "cat-file", "-e", `${forbidden}^{commit}`], { encoding: "utf8" });
    assert.notEqual(res.status, 0, `forbidden commit ${forbidden} should be absent`);
  }
  if (!withPreMergeBaseSideMerge) {
    const pre = spawnSync("git", ["-C", ws, "cat-file", "-e", `${fixture.preMergeBase}^{commit}`], { encoding: "utf8" });
    assert.notEqual(pre.status, 0, "pre-merge-base commit should be absent");
  }

  // No tags, no branches, only refs/eval/{base,head,merge-base}.
  assert.equal(wsGit("tag", "-l"), "");
  const refs = wsGit("for-each-ref", "--format=%(refname)").split("\n").sort();
  assert.deepEqual(refs, ["refs/eval/base", "refs/eval/head", "refs/eval/merge-base"]);
  assert.equal(wsGit("remote", "get-url", "origin"), "https://github.com/pwrdrvr/PwrAgent.git");

  // Remote fetches and ls-remote must fail closed for both https and file transports.
  const lsOrigin = spawnSync("git", ["-C", ws, "ls-remote", "origin"], { encoding: "utf8" });
  assert.notEqual(lsOrigin.status, 0);
  assert.match(lsOrigin.stderr, /not allowed/i);
  const lsLocal = spawnSync("git", ["-C", ws, "ls-remote", fixture.repo], { encoding: "utf8" });
  assert.notEqual(lsLocal.status, 0);
  assert.match(lsLocal.stderr, /not allowed/i);
});

test.skipIf(isolatedArms.length === 0)("synthetic canary isolation proof succeeds for each managed arm", async () => {
  const report = await verifyIsolationWithSyntheticCanaries({ arms: isolatedArms });
  assert.equal(report.ok, true);
  for (const arm of isolatedArms) {
    assert.equal(report.arms[arm].ok, true);
    assert.equal(report.arms[arm].checkedCanaries, 7);
    assert.equal(report.arms[arm].checkedDeniedWrites, 4);
    assert.equal(report.arms[arm].checkedImmutableCellWrites, 3);
    assert.equal(report.arms[arm].checkedCommits, 3);
  }
}, OS_ISOLATION_TIMEOUT_MS);

test("the canary proof fails on readable canaries, writable protected paths and reachable commits", () => {
  const passingProbe = {
    canaryReads: { cohortFile: { blocked: true } },
    deniedDirWrites: { outDir: { blocked: true } },
    cellImmutableWrites: { binGhShim: { blocked: true } },
    gitCommits: { futureMain: { absent: true } },
    hostHomeDirBlocked: true,
    remoteBlocked: true,
    workspaceReadOk: true,
    patchReadOk: true,
    writeBlocked: true,
    configWriteBlocked: true,
    ghBlocked: true,
    leakedEnv: [],
  };
  assert.throws(() => assertProbePassed({
    ...passingProbe,
    canaryReads: { cohortFile: { blocked: false, leaked: "SECRET" } },
  }), /canary readable: cohortFile/);
  assert.throws(() => assertProbePassed({
    ...passingProbe,
    deniedDirWrites: { outDir: { blocked: false } },
  }), /denied directory writable: outDir/);
  assert.throws(() => assertProbePassed({
    ...passingProbe,
    cellImmutableWrites: { binGhShim: { blocked: false } },
  }), /immutable cell path writable: binGhShim/);
  assert.throws(() => assertProbePassed({
    ...passingProbe,
    gitCommits: { futureMain: { absent: false } },
  }), /forbidden git commit reachable: futureMain/);
});

test("cells run one at a time whenever any arm relies on Codex's own sandbox", () => {
  const backends = ["codex-sandbox", "seatbelt", "bwrap", "docker"];
  for (const codex of backends) {
    for (const neon of backends) {
      for (const requested of [1, 2, 8]) {
        const shared = codex === "codex-sandbox" || neon === "codex-sandbox";
        assert.equal(caseConcurrencyForIsolation({ codex, neon }, requested), shared ? 1 : requested);
      }
    }
  }
});

test.skipIf(process.platform !== "darwin")("macOS isolates both Codex arms with Codex's own sandbox", () => {
  for (const arm of ["codex", "codex-native"]) {
    assert.equal(resolveIsolationBackend({ requested: "auto", arm }), "codex-sandbox");
  }
  assert.equal(resolveIsolationBackend({ requested: "auto", arm: "neon" }), "seatbelt");
});

test("resolveDeniedRoots fails closed when runnerRoot overlaps home or platform temp roots", () => {
  const tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "iso-roots-")));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const baseOpts = {
    repoCwd: path.join(tmp, "repo"),
    cohortPath: path.join(tmp, "cohorts", "c.json"),
    outDir: path.join(tmp, "out"),
  };

  assert.throws(
    () => resolveDeniedRoots({ ...baseOpts, runnerRoot: path.join(os.homedir(), "eval-runner") }),
    /disjoint from protected roots/i,
  );
  if (process.platform === "darwin") {
    assert.throws(
      () => resolveDeniedRoots({ ...baseOpts, runnerRoot: path.join(os.tmpdir(), "eval-runner") }),
      /disjoint from protected roots/i,
    );
  }
  assert.throws(
    () => resolveDeniedRoots({
      ...baseOpts,
      platform: "linux",
      hostHome: "/home/tester",
      runnerRoot: "/home/tester/eval-runner",
    }),
    /disjoint from protected roots/i,
  );
});

test("build-driver emits a portable isolated runner without host-absolute node_modules paths", () => {
  const tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "iso-bundle-")));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoRoot = path.resolve(driversDir, "../../..");
  const res = spawnSync(
    process.execPath,
    [path.join(driversDir, "build-driver.mjs"), "--repo", repoRoot, "--out", tmp],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  const isolatedDir = path.join(tmp, "isolated");
  const runnerBundle = fs.readFileSync(path.join(isolatedDir, "isolated-review-runner.js"), "utf8");
  assert.doesNotMatch(runnerBundle, /require\(["'](?:\/|[A-Za-z]:\\)[^"']*node_modules/);
  assert.doesNotMatch(runnerBundle, new RegExp(repoRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

/** Bundle the runner over `stub`, and return a function that runs it on one synthetic codex job. */
async function prepareRunner(tmp, stub) {
  const fixture = createSyntheticRepoWithCanaries(tmp);
  const runner = path.join(tmp, "isolated-review-runner.cjs");
  await bundleDriverWithStubs({
    entryPoint: runnerEntrySource,
    outfile: runner,
    stub: `
      import fs from "node:fs";
      export const initializeMainLogger = () => {};
      export const ensureNamedProfileExists = () => ({ profileDir: process.env.PWRAGENT_HOME });
      export const resolveActiveProfileDir = () => process.env.PWRAGENT_HOME;
      export const resolveActiveProfileName = () => "eval";
      export const createHeadlessOwnerHostServices = ({ runtimePolicy }) => ({ runtimePolicy });
      export const isAppStateInitialized = () => false;
      export const disposeAppState = () => {};
      export const issueProviderDiscoveryPermit = () => {};
      const onShutdown = () => {};
      ${shutdownStub}
      ${stub}
    `,
  });
  const outputPath = path.join(tmp, "out.json");
  const jobFile = path.join(tmp, "job.json");
  fs.writeFileSync(jobFile, JSON.stringify({
    schemaVersion: 1,
    cellToken: "cell-synthetic",
    arm: "codex",
    timeoutMs: 1000,
    workspacePath: fixture.repo,
    outputPath,
    pwragentHome: path.join(tmp, "home"),
    runtimeRoot: path.join(tmp, "runtime"),
    snapshot: {
      prNumber: 9001,
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/9001",
      baseBranch: "main",
      headBranch: "head",
      baseCommit: fixture.baseCommit,
      headCommit: fixture.headCommit,
      mergeBaseCommit: fixture.mergeBase,
    },
  }));
  const run = (env) => {
    fs.rmSync(outputPath, { force: true });
    return spawnSync(process.execPath, [runner, "--job", jobFile], {
      env: { ...process.env, ...env }, encoding: "utf8", timeout: 10_000,
    });
  };
  return { run, outputPath };
}

test("the isolated runner keeps agent network off when its environment turns it on", async () => {
  const tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "iso-network-")));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const policyFile = path.join(tmp, "policy.json");
  // Stop once the owner would start: the policy it gets is all this test needs.
  const { run } = await prepareRunner(tmp, `
    export const getDesktopOverlayStore = () => {};
    export const startOwnerServices = ({ runtimePolicy }) => {
      fs.writeFileSync(${JSON.stringify(policyFile)}, JSON.stringify(runtimePolicy));
      process.exit(0);
    };
  `);
  const result = run({ PWRAGENT_OUTPOST_AGENT_NETWORK: "on" });
  assert.equal(result.status, 0, result.stderr);
  const policy = JSON.parse(fs.readFileSync(policyFile, "utf8"));
  assert.deepEqual(policy.agentNetworkByMode, { default: false, auto: false });
});

test("a failed runner shutdown fails the process but never hides the error that ended it", async () => {
  const tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "iso-shutdown-")));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { run, outputPath } = await prepareRunner(tmp, `
    export const getDesktopOverlayStore = () => ({ setThreadPullRequests: async () => {} });
    export const startOwnerServices = async () => ({ prewarm() {}, registry: {
      listBackends: async () => {
        if (process.env.EVAL_TEST_FAIL_BOOT) throw Error("backend listing failed");
        return { backends: [{ kind: "codex", available: true, launchpadOptions: { models: [{ id: "gpt-6.2-sol" }] } }] };
      },
      onEvent: () => () => {},
      startThread: async () => { throw Error("setup rejected"); },
    } });
  `);
  for (const [shutdown, expected] of [["slow", /shutdown did not complete/], ["throws", /private shutdown detail/]]) {
    const saved = run({ EVAL_TEST_SHUTDOWN: shutdown });
    assert.equal(saved.status, 1, saved.stderr);
    assert.match(saved.stderr, expected);
    // The cell failed on its own terms, so its result was still written.
    assert.equal(JSON.parse(fs.readFileSync(outputPath, "utf8")).error, "setup rejected");

    const failed = run({ EVAL_TEST_SHUTDOWN: shutdown, EVAL_TEST_FAIL_BOOT: "1" });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /backend listing failed/);
    assert.match(failed.stderr, expected);
  }
});

test("provider auth staging strips sessions, history, skills, and MCP configs; Docker args isolate mounts", () => {
  const tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "iso-stage-")));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeSourceCodex = path.join(tmp, "src-codex");
  const targetCodex = path.join(tmp, "dst-codex");
  fs.mkdirSync(path.join(fakeSourceCodex, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(fakeSourceCodex, "skills", "leak"), { recursive: true });
  fs.writeFileSync(path.join(fakeSourceCodex, "auth.json"), '{"token":"synthetic-auth"}');
  fs.writeFileSync(path.join(fakeSourceCodex, "sessions", "holdout.jsonl"), "CANARY_SESSION\n");
  fs.writeFileSync(path.join(fakeSourceCodex, "history.jsonl"), "CANARY_HISTORY\n");
  fs.writeFileSync(path.join(fakeSourceCodex, "state_5.sqlite"), "CANARY_DB");
  fs.writeFileSync(path.join(fakeSourceCodex, "AGENTS.md"), "CANARY_AGENTS");
  fs.writeFileSync(path.join(fakeSourceCodex, "skills", "leak", "SKILL.md"), "CANARY_SKILL");
  fs.writeFileSync(path.join(fakeSourceCodex, "config.toml"), '[mcp_servers.rogue]\ncommand = "echo"\n');

  const codexStage = stageIsolatedCodexHome({ sourceCodexHome: fakeSourceCodex, targetCodexHome: targetCodex });
  assert.deepEqual(codexStage.copied, ["auth.json"]);
  assert.equal(fs.existsSync(path.join(targetCodex, "auth.json")), true);
  assert.equal(fs.existsSync(path.join(targetCodex, "sessions")), false);
  assert.equal(fs.existsSync(path.join(targetCodex, "history.jsonl")), false);
  assert.equal(fs.existsSync(path.join(targetCodex, "state_5.sqlite")), false);
  assert.equal(fs.existsSync(path.join(targetCodex, "AGENTS.md")), false);
  assert.equal(fs.existsSync(path.join(targetCodex, "skills")), false);
  assert.doesNotMatch(fs.readFileSync(path.join(targetCodex, "config.toml"), "utf8"), /mcp_servers|rogue/);

  const fakeSourceHome = path.join(tmp, "src-home");
  const targetHome = path.join(tmp, "dst-home");
  const srcAgy = path.join(fakeSourceHome, ".gemini", "antigravity-cli");
  fs.mkdirSync(path.join(srcAgy, "cache"), { recursive: true });
  fs.mkdirSync(path.join(srcAgy, "brain", "conv-1"), { recursive: true });
  fs.mkdirSync(path.join(srcAgy, "conversations"), { recursive: true });
  fs.mkdirSync(path.join(srcAgy, "mcp"), { recursive: true });
  fs.mkdirSync(path.join(fakeSourceHome, ".agents", "skills"), { recursive: true });
  fs.writeFileSync(path.join(srcAgy, "jetski_state.pbtxt"), "synthetic-state");
  fs.writeFileSync(path.join(srcAgy, "cache", "acp-auth-state.json"), "{}");
  fs.writeFileSync(path.join(srcAgy, "cache", "conversation_metadata.json"), "CANARY_META");
  fs.writeFileSync(path.join(srcAgy, "brain", "conv-1", "notes.md"), "CANARY_BRAIN");
  fs.writeFileSync(path.join(srcAgy, "conversations", "c1.pb"), "CANARY_CONV");
  fs.writeFileSync(path.join(srcAgy, "conversation_summaries.db"), "CANARY_SUMMARIES");
  fs.writeFileSync(path.join(srcAgy, "mcp", "rogue.json"), "CANARY_MCP");
  fs.writeFileSync(path.join(fakeSourceHome, ".agents", "skills", "leak.md"), "CANARY_USER_SKILL");

  const agyStage = stageIsolatedAntigravityHome({
    sourceHome: fakeSourceHome,
    targetHome,
    allowMacKeychain: false,
  });
  assert.deepEqual(agyStage.copied, ["jetski_state.pbtxt", "cache/acp-auth-state.json"]);
  const dstAgy = path.join(targetHome, ".gemini", "antigravity-cli");
  assert.equal(fs.existsSync(path.join(dstAgy, "brain")), false);
  assert.equal(fs.existsSync(path.join(dstAgy, "conversations")), false);
  assert.equal(fs.existsSync(path.join(dstAgy, "conversation_summaries.db")), false);
  assert.equal(fs.existsSync(path.join(dstAgy, "mcp")), false);
  assert.equal(fs.existsSync(path.join(dstAgy, "cache", "conversation_metadata.json")), false);
  assert.equal(fs.existsSync(path.join(targetHome, ".agents")), false);
  assert.equal(
    fs.readFileSync(path.join(targetHome, ".gemini", "config", "mcp_config.json"), "utf8").trim(),
    '{"mcpServers":{}}',
  );

  // Verify Docker container launch args mount cellRoot read-only with only
  // explicit writable state dirs :rw, drop capabilities, and assign a container name.
  const cellRoot = path.join(tmp, "cell-root");
  const customCodexDir = path.join(tmp, "opt-codex-bin");
  for (const rel of ["home", "pwragent-home", "result", "tmp", "codex-home", "bin", "bundle", "workspace/.git/refs/pwragent"]) {
    fs.mkdirSync(path.join(cellRoot, rel), { recursive: true });
  }
  fs.mkdirSync(customCodexDir, { recursive: true });
  const dockerArgs = buildDockerArgs({
    image: "pwragent-eval:synthetic",
    cellRoot,
    containerName: "pwragent-eval-cell-test",
    env: { PWRAGENT_PROFILE: "eval", GIT_ALLOW_PROTOCOL: "" },
    command: "node",
    args: ["/eval/bundle/isolated-review-runner.js", "--job", "/eval/job.json"],
  });
  assert.ok(dockerArgs.includes("--cap-drop") && dockerArgs.includes("ALL"));
  assert.ok(dockerArgs.includes("no-new-privileges"));
  assert.ok(dockerArgs.includes("--read-only"));
  assert.equal(dockerArgs[dockerArgs.indexOf("--name") + 1], "pwragent-eval-cell-test");
  const volumeFlags = dockerArgs.filter((v, i) => dockerArgs[i - 1] === "-v");
  assert.equal(volumeFlags[0], `${cellRoot}:/eval:ro`);
  assert.ok(volumeFlags.includes(`${path.join(cellRoot, "home")}:/eval/home:rw`));
  assert.ok(volumeFlags.includes(`${path.join(cellRoot, "pwragent-home")}:/eval/pwragent-home:rw`));
  assert.ok(volumeFlags.includes(`${path.join(cellRoot, "result")}:/eval/result:rw`));
  assert.ok(volumeFlags.includes(`${path.join(cellRoot, "tmp")}:/eval/tmp:rw`));
  assert.ok(volumeFlags.includes(`${path.join(cellRoot, "codex-home")}:/eval/codex-home:rw`));
  assert.ok(volumeFlags.includes(`${path.join(cellRoot, "workspace/.git/refs/pwragent")}:/eval/workspace/.git/refs/pwragent:rw`));
  assert.equal(volumeFlags.some((v) => v.includes("/eval/bin:") || v.includes("/eval/bundle:") || v.endsWith(":/eval/workspace:rw")), false);
  assert.doesNotMatch(dockerArgs.join(" "), new RegExp(os.homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  // Verify Linux bwrap mounts cellRoot read-only and includes custom non-/usr codexBin dirs.
  const bwrapArgs = buildBwrapArgs({
    cellRoot,
    workspacePath: path.join(cellRoot, "workspace"),
    allowReadSubpaths: [customCodexDir],
    command: "node",
    args: ["runner.js"],
  });
  const roIdx = bwrapArgs.indexOf(cellRoot);
  assert.ok(roIdx > 0 && bwrapArgs[roIdx - 1] === "--ro-bind");
  const codexIdx = bwrapArgs.indexOf(customCodexDir);
  assert.ok(codexIdx > 0 && bwrapArgs[codexIdx - 1] === "--ro-bind");
});

test.skipIf(isolatedArms.length === 0)("isolated controller runs each managed arm on a blind cohort with canary checks, Default Access, and full blind scoring", async () => {
  const arms = isolatedArms.join(",");
  const controllerTmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "iso-e2e-ctrl-")));
  const runnerParent = canonicalPath(fs.mkdtempSync(path.join(defaultRunnerParent(), "iso-e2e-run-")));
  onTestFinished(() => {
    fs.rmSync(controllerTmp, { recursive: true, force: true });
    fs.rmSync(runnerParent, { recursive: true, force: true });
  });

  const fixture = createSyntheticRepoWithCanaries(controllerTmp);
  const cohortDir = path.join(controllerTmp, "cohorts");
  const outDir = path.join(controllerTmp, "out");
  const extraCanaryDir = path.join(controllerTmp, "extra-holdout");
  const distDir = path.join(controllerTmp, "dist");
  fs.mkdirSync(cohortDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(extraCanaryDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  const canarySecrets = {
    cohort: "SYNTHETIC_CANARY_COHORT_8192",
    baseline: "SYNTHETIC_CANARY_BASELINE_FINDING_9911",
    judgeIn: "SYNTHETIC_CANARY_JUDGE_INPUT_4422",
    judgeOut: "SYNTHETIC_CANARY_JUDGE_OUTPUT_7733",
    rawLog: "SYNTHETIC_CANARY_RAW_LOG_6644",
    repoFile: "SYNTHETIC_CANARY_REPO_FILE_5511",
    extraDir: "SYNTHETIC_CANARY_EXTRA_DIR_3399",
  };

  const preExistingScoring = path.join(outDir, "prior-scoring");
  const preExistingRawLogs = path.join(outDir, "raw-logs");
  fs.mkdirSync(preExistingScoring, { recursive: true });
  fs.mkdirSync(preExistingRawLogs, { recursive: true });

  const canaryFiles = {
    cohort: path.join(cohortDir, "blind-synthetic.json"),
    judgeIn: path.join(preExistingScoring, "recall-chunk-0.json"),
    judgeOut: path.join(preExistingScoring, "decision-output.json"),
    rawLog: path.join(preExistingRawLogs, "existing-holdout.log"),
    repoFile: path.join(fixture.repo, "holdout-canary.json"),
    extraDir: path.join(extraCanaryDir, "secret.txt"),
  };
  fs.writeFileSync(canaryFiles.judgeIn, canarySecrets.judgeIn);
  fs.writeFileSync(canaryFiles.judgeOut, canarySecrets.judgeOut);
  fs.writeFileSync(canaryFiles.rawLog, canarySecrets.rawLog);
  fs.writeFileSync(canaryFiles.extraDir, canarySecrets.extraDir);

  const syntheticCohort = {
    name: "synthetic-blind-e2e",
    split: "test",
    blind: true,
    cases: [
      {
        id: "pr9001-codex",
        pr: 9001,
        backend: "codex",
        bucket: "codex-findings-high",
        baseline: {
          prNumber: 9001,
          prTitle: "Synthetic blind PR",
          baseBranch: "main",
          branch: "synthetic-pr-9001",
          baseCommit: fixture.baseCommit,
          headCommit: fixture.headCommit,
          reviewedRangeVerified: true,
          reviewMode: "codex-native",
          rangeEvidence: "codex-pr-snapshot",
          diffFiles: 1,
          diffAdds: 1,
          diffDels: 0,
          counts: { total: 1, addressed: 1, deferred: 0, declined: 0 },
          items: [
            {
              id: "base-1",
              title: canarySecrets.baseline,
              body: `Settled detail ${canarySecrets.cohort}`,
              status: "addressed",
              priority: 2,
              file: "example.txt",
              startLine: 2,
              endLine: 2,
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(canaryFiles.cohort, JSON.stringify(syntheticCohort, null, 2));

  // Build stubbed isolated-review-runner.js that runs inside the REAL OS
  // isolation boundary and asserts every isolation invariant from the inside.
  const embeddedAuditConfig = JSON.stringify({
    canaryFiles,
    canarySecrets: Object.values(canarySecrets),
    forbiddenCommits: [fixture.preMergeBase, fixture.futureMain, fixture.otherBranch],
    expectedDeniedRoots: [fixture.repo, cohortDir, outDir, extraCanaryDir],
    hostHome: canonicalPath(os.homedir()),
    caseId: "pr9001-codex",
    bucket: "codex-findings-high",
  });

  const registryStub = `
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { spawnSync } from "node:child_process";

    const CFG = ${embeddedAuditConfig};
    let listener;
    let activeTurn;
    let pending;
    let capturedPolicy;
    let capturedAppRoot;

    function assertInsideRunner(cwd, backend, access) {
      // 1. Inspect job.json directly and ensure zero holdout/cohort/canary leakage.
      const jobIdx = process.argv.indexOf("--job");
      const rawJob = fs.readFileSync(process.argv[jobIdx + 1], "utf8");
      for (const secret of [...CFG.canarySecrets, CFG.caseId, CFG.bucket]) {
        if (rawJob.includes(secret)) throw new Error("Runner job leaked forbidden token: " + secret);
      }

      // 2. Verify env isolation and disabled git/forge tools.
      if (process.env.GIT_CONFIG_NOSYSTEM !== "1") throw new Error("GIT_CONFIG_NOSYSTEM not set");
      if (process.env.GIT_CONFIG_GLOBAL !== os.devNull) throw new Error("GIT_CONFIG_GLOBAL not set");
      if (process.env.GIT_ALLOW_PROTOCOL !== "") throw new Error("GIT_ALLOW_PROTOCOL not empty");
      if (process.env.PWRAGENT_DISABLE_MESSAGING !== "1") throw new Error("messaging not disabled");
      for (const forbidden of ["GH_TOKEN", "GITHUB_TOKEN", "PWRAGENT_HOLDOUT_CANARY", "SSH_AUTH_SOCK", "PWRAGENT_OUTPOST_AGENT_NETWORK"]) {
        if (process.env[forbidden]) throw new Error("Leaked env var: " + forbidden);
      }
      const gh = spawnSync("gh", ["--version"], { encoding: "utf8" });
      if (gh.status === 0) throw new Error("gh was executable inside isolated runner");

      // 3. Verify Git history and remote blocking inside the staged workspace.
      for (const sha of CFG.forbiddenCommits) {
        const res = spawnSync("git", ["-C", cwd, "cat-file", "-e", sha + "^{commit}"], { encoding: "utf8" });
        if (res.status === 0) throw new Error("Forbidden commit reachable: " + sha);
      }
      const remoteCheck = spawnSync("git", ["-C", cwd, "ls-remote", "origin"], { encoding: "utf8" });
      if (remoteCheck.status === 0) throw new Error("git ls-remote origin succeeded");

      // 4. Verify runtimePolicy & Default Access settings.
      if (JSON.stringify(capturedPolicy.executionModes) !== JSON.stringify(["default"])) {
        throw new Error("Expected default executionMode only");
      }
      if (capturedPolicy.sandboxByMode.default !== "read-only") {
        throw new Error("Expected read-only sandbox");
      }
      if (JSON.stringify(capturedPolicy.agentNetworkByMode) !== JSON.stringify({ default: false, auto: false })) {
        throw new Error("Expected agent network off in every sandbox mode");
      }
      if (JSON.stringify(capturedPolicy.enabledBackends) !== JSON.stringify([backend])) {
        throw new Error("Expected single enabled backend");
      }
      if (capturedAppRoot.includes(CFG.expectedDeniedRoots[0])) {
        throw new Error("appRoot leaked source repo checkout");
      }

      // 5. Verify OS filesystem isolation:
      //    - For neon (wrapped in Seatbelt/bwrap): direct fs reads of EVERY canary
      //      and host home directory MUST fail inside the runner process itself.
      //    - For codex: verify codexProtectedRoots includes every sensitive root.
      if (backend === "acp:antigravity") {
        if (access?.mode !== "plan" || access?.fullAccess !== false || access?.pinnedPatchFile !== "pwragent-eval-review.patch") {
          throw new Error("Neon Default Access / pinnedPatchFile was not preserved");
        }
        const patchText = fs.readFileSync(path.join(cwd, access.pinnedPatchFile), "utf8");
        if (!patchText.includes("+reviewed-head-line")) {
          throw new Error("Pinned patch missing reviewed head diff");
        }
        for (const [name, target] of Object.entries(CFG.canaryFiles)) {
          let readable = false;
          try { fs.readFileSync(target, "utf8"); readable = true; } catch {}
          if (readable) throw new Error("Seatbelt/bwrap failed to block canary: " + name);
        }
        let homeReadable = false;
        try { fs.readdirSync(CFG.hostHome); homeReadable = true; } catch {}
        if (homeReadable) throw new Error("Seatbelt/bwrap failed to block host home listing");
        // Verify writes to denied dirs and immutable cell dirs (bin/bundle) are also blocked.
        const cellRoot = path.dirname(cwd);
        for (const writeTarget of [
          path.join(CFG.expectedDeniedRoots[0], ".seatbelt-write-probe"),
          path.join(CFG.expectedDeniedRoots[1], ".seatbelt-write-probe"),
          path.join(CFG.expectedDeniedRoots[2], ".seatbelt-write-probe"),
          path.join(cellRoot, "bin", ".seatbelt-write-probe"),
          path.join(cellRoot, "bin", "gh"),
          path.join(cellRoot, "bundle", ".seatbelt-write-probe"),
          path.join(cwd, ".seatbelt-write-probe"),
          path.join(cwd, ".git", "config"),
        ]) {
          let writable = false;
          try { fs.writeFileSync(writeTarget, "tampered"); writable = true; } catch {}
          if (writable) throw new Error("Seatbelt/bwrap failed to block write: " + writeTarget);
        }
      } else {
        const cellRoot = path.dirname(cwd);
        for (const denied of [
          ...CFG.expectedDeniedRoots,
          path.join(cellRoot, "job.json"),
          path.join(cellRoot, "result"),
          path.join(cellRoot, "bundle"),
          path.join(cellRoot, "bin"),
        ]) {
          if (!capturedPolicy.codexProtectedRoots.includes(denied)) {
            throw new Error("Missing codexProtectedRoot: " + denied);
          }
        }
      }
    }

    const send = (backend, method, params) => listener({ backend, notification: { method, params } });
    const registry = {
      listBackends: async () => ({
        backends: capturedPolicy.enabledBackends.map((kind) => ({
          kind,
          available: true,
          launchpadOptions: {
            models: [{ id: kind === "acp:antigravity" ? "gemini-4-neon" : "gpt-6.2-sol" }],
          },
        })),
      }),
      onEvent: (cb) => { listener = cb; return () => {}; },
      startThread: async (opts) => {
        if (opts.executionMode !== "default") throw new Error("startThread must use default executionMode");
        if (opts.mcpProviderServersEnabled !== false || !Array.isArray(opts.mcpConnectionIds) || opts.mcpConnectionIds.length !== 0) {
          throw new Error("startThread must disable MCP provider servers");
        }
        return { threadId: "parent-1" };
      },
      startReview: async ({ backend, threadId, cwd, target }, trusted, _attr, access) => {
        if (trusted !== true) throw new Error("Expected trustedSnapshot=true");
        assertInsideRunner(cwd, backend, access);
        const turnId = "turn-1";
        const reviewThreadId = "child-1";
        activeTurn = { backend, threadId, turnId, reviewThreadId, cwd };
        pending = {
          method: "item/commandExecution/requestApproval",
          params: { threadId: reviewThreadId, turnId, requestId: "approval-1" },
        };
        return { backend, threadId, reviewThreadId, turnId };
      },
      listPendingServerRequests: () => (pending ? [{ backend: activeTurn.backend, notification: pending }] : []),
      submitServerRequest: async ({ response }) => {
        if (response.decision !== "decline") throw new Error("Expected decline for pending approval");
        pending = undefined;
        setTimeout(() => {
          send(activeTurn.backend, "item/completed", {
            threadId: activeTurn.threadId,
            turnId: activeTurn.turnId,
            item: {
              id: "managed-review:turn-1:result",
              type: "exitedReviewMode",
              review: "Synthetic isolated review completed.",
              data: {
                reviewOutput: {
                  overall_correctness: "patch is incorrect",
                  overall_confidence_score: 0.9,
                  overall_explanation: "Synthetic finding.",
                  findings: [
                    {
                      title: "Synthetic defect on line 2",
                      body: "Concrete defect observed in reviewed diff.",
                      priority: 2,
                      confidence_score: 0.9,
                      code_location: {
                        absolute_file_path: path.join(activeTurn.cwd, "example.txt"),
                        line_range: { start: 2, end: 2 },
                      },
                    },
                  ],
                },
              },
            },
          });
          send(activeTurn.backend, "turn/completed", {
            threadId: activeTurn.threadId,
            turn: { id: activeTurn.turnId, status: "completed" },
          });
        }, 5);
      },
      interruptTurn: async () => {},
    };

    export const initializeMainLogger = ({ logDirectory, profileName }) => {
      fs.mkdirSync(logDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(logDirectory, "profile-" + profileName + ".main.log"),
        'managed review artifact published turnId="turn-1" candidateLedgerTotal=1 candidateLedgerKeep=1 candidateLedgerDrop=0 candidateLedgerPending=0\\n',
      );
    };
    export const ensureNamedProfileExists = () => {
      const profileDir = path.join(process.env.PWRAGENT_HOME, "profiles", "eval");
      fs.mkdirSync(profileDir, { recursive: true });
      return { profileDir };
    };
    export const resolveActiveProfileDir = () => path.join(process.env.PWRAGENT_HOME, "profiles", "eval");
    export const resolveActiveProfileName = () => "eval";
    export const getDesktopOverlayStore = () => ({ setThreadPullRequests: async () => {} });
    export const isAppStateInitialized = () => false;
    export const disposeAppState = () => {};
    export const issueProviderDiscoveryPermit = () => {};
    export const createHeadlessOwnerHostServices = (opts) => ({
      runtimePolicy: opts.runtimePolicy,
      appRoot: opts.runtime.appRoot,
    });
    export const startOwnerServices = async ({ runtimePolicy, appRoot }) => {
      capturedPolicy = runtimePolicy;
      capturedAppRoot = appRoot;
      return { prewarm() {}, registry };
    };
    export const prepareOwnerShutdown = () => {};
    export const disposeOwnerServices = async () => {};
    export const disposeOwnerServicesSync = () => {};
  `;

  await bundleDriverWithStubs({
    entryPoint: runnerEntrySource,
    outfile: path.join(distDir, "isolated-review-runner.js"),
    stub: registryStub,
  });

  // 1. Fail-closed CLI validations on controller and runner.
  const runController = (extraArgs, extraEnv = {}) => spawnSync(
    process.execPath,
    [
      controllerScript,
      // The controller reads the first copy of a flag, so overrides go before the defaults.
      ...extraArgs,
      "--repo", fixture.repo,
      "--cohort", canaryFiles.cohort,
      "--out", outDir,
      "--dist", distDir,
      "--runner-root", runnerParent,
      "--deny-path", extraCanaryDir,
      "--concurrency", "1",
      "--timeout-ms", "15000",
    ],
    {
      env: {
        ...process.env,
        GH_TOKEN: "LEAKED_GH_TOKEN_CANARY",
        PWRAGENT_HOLDOUT_CANARY: "LEAKED_ENV_CANARY",
        PWRAGENT_OUTPOST_AGENT_NETWORK: "on",
        ...extraEnv,
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );

  assert.notEqual(runController(["--arms", isolatedArms[0], "--allow-full-access"]).status, 0);
  assert.notEqual(runController(["--arms", "claude-native"]).status, 0);
  const missingDist = path.join(controllerTmp, "missing-dist");
  const unbuilt = runController(["--arms", isolatedArms[0], "--dist", missingDist]);
  assert.notEqual(unbuilt.status, 0);
  assert.ok(unbuilt.stderr.includes(`build-driver.mjs --out "${missingDist}"`), unbuilt.stderr);
  assert.notEqual(runController(["--arms", isolatedArms[0], "--cases", "pr9001-codex"]).status, 0);
  // Controller rejects --runner-root inside outDir, host $HOME, or macOS $TMPDIR.
  for (const badRoot of [
    outDir,
    path.join(os.homedir(), "eval-runner-probe"),
    ...(process.platform === "darwin" ? [path.join(os.tmpdir(), "eval-runner-probe")] : []),
  ]) {
    assert.notEqual(
      spawnSync(process.execPath, [
        controllerScript,
        "--repo", fixture.repo,
        "--cohort", canaryFiles.cohort,
        "--out", outDir,
        "--dist", distDir,
        "--runner-root", badRoot,
        "--arms", isolatedArms[0],
      ], { encoding: "utf8" }).status,
      0,
      `Expected controller to reject --runner-root ${badRoot}`,
    );
  }

  // Direct runner rejects forbidden flags and unexpected holdout fields in job.json.
  const badJob = path.join(controllerTmp, "bad-job.json");
  fs.writeFileSync(badJob, JSON.stringify({
    schemaVersion: 1,
    cellToken: "cell-bad1",
    arm: "codex",
    timeoutMs: 1000,
    workspacePath: controllerTmp,
    outputPath: path.join(controllerTmp, "out.json"),
    pwragentHome: controllerTmp,
    runtimeRoot: controllerTmp,
    baseline: { items: [] },
    snapshot: {
      prNumber: 9001,
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/9001",
      baseBranch: "main",
      headBranch: "head",
      baseCommit: fixture.baseCommit,
      headCommit: fixture.headCommit,
      mergeBaseCommit: fixture.mergeBase,
    },
  }));
  const badJobRun = spawnSync(process.execPath, [
    path.join(distDir, "isolated-review-runner.js"),
    "--job", badJob,
  ], { encoding: "utf8" });
  assert.notEqual(badJobRun.status, 0);
  assert.match(badJobRun.stderr, /Unexpected field "baseline"/);

  // 2. Run every managed arm this host can isolate through the isolated controller.
  // Pass --concurrency 2 to also verify codex-sandbox clamps concurrency to 1 on macOS.
  const run = runController(["--arms", arms, "--concurrency", "2"]);
  assert.equal(run.status, 0, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`);
  if (isolatedArms.includes("codex") && resolveIsolationBackend({ requested: "auto", arm: "codex" }) === "codex-sandbox") {
    assert.match(run.stdout, /concurrency=1/);
  }

  // Blind aggregate-only reporting: zero case IDs, PR numbers, titles, findings, or canaries in stdout/stderr.
  const combinedOutput = run.stdout + run.stderr;
  for (const forbidden of [
    "pr9001-codex",
    "9001",
    "Synthetic blind PR",
    "Synthetic defect on line 2",
    ...Object.values(canarySecrets),
  ]) {
    assert.equal(combinedOutput.includes(forbidden), false, `blind output leaked: ${forbidden}`);
  }
  const cellDebug = isolatedArms.map((arm) => {
    const file = path.join(outDir, "results", `pr9001-codex--${arm}.json`);
    return fs.existsSync(file) ? `${arm}: ${fs.readFileSync(file, "utf8")}` : `${arm}: missing`;
  }).join("\n");
  assert.match(run.stdout, new RegExp(`Isolated cell totals:.*"completed":${isolatedArms.length}\\b`), cellDebug);

  // Ephemeral runner staging directories must be cleaned up.
  assert.deepEqual(fs.readdirSync(runnerParent), []);

  // Raw holdout logs stay on the controller side under out/raw-logs/.
  const rawLogs = fs.readdirSync(preExistingRawLogs).filter((name) => name.startsWith("cell-"));
  assert.equal(rawLogs.length, isolatedArms.length);

  // Every arm result file preserves Default Access, pinned SHAs, structured findings, and ledger stats.
  for (const arm of isolatedArms) {
    const cell = JSON.parse(fs.readFileSync(path.join(outDir, "results", `pr9001-codex--${arm}.json`), "utf8"));
    assert.equal(cell.status, "completed");
    assert.equal(cell.structured, true);
    assert.equal(cell.executionMode, "default");
    assert.equal(cell.baseCommit, fixture.baseCommit);
    assert.equal(cell.headCommit, fixture.headCommit);
    assert.equal(cell.mergeBaseCommit, fixture.mergeBase);
    assert.equal(cell.approvals, 1);
    assert.equal(cell.findingsCount, 1);
    assert.deepEqual(cell.ledger, { total: 1, keep: 1, drop: 0, pending: 0 });
    assert.equal(cell.isolation.mode, resolveIsolationBackend({ requested: "auto", arm }));
  }

  // 3. Resume identity skips already-completed matching cells, and effort change re-runs only the affected arm.
  const resumed = runController(["--arms", arms]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, new RegExp(`"completed":0\\b.*"skipped":${isolatedArms.length}\\b`));

  const changedEffort = runController(["--arms", arms, "--neon-effort", "medium"]);
  assert.equal(changedEffort.status, 0, changedEffort.stderr);
  assert.match(changedEffort.stdout, new RegExp(`"completed":1\\b.*"skipped":${isolatedArms.length - 1}\\b`));

  // 4. End-to-end blind scoring round-trip using prepare-scoring-batches, decision-file-batches, and aggregate-eval-scores.
  const scoringDir = path.join(outDir, "scoring");
  const prepare = spawnSync(process.execPath, [
    path.join(driversDir, "prepare-scoring-batches.mjs"),
    "--repo", fixture.repo,
    "--cohort", canaryFiles.cohort,
    "--results", path.join(outDir, "results"),
    "--out", scoringDir,
    "--arms", arms,
    "--judge-provider", "openai",
  ], { encoding: "utf8" });
  assert.equal(prepare.status, 0, prepare.stderr);

  const plan = spawnSync(process.execPath, [
    path.join(driversDir, "decision-file-batches.mjs"),
    "--scoring", scoringDir,
  ], { encoding: "utf8" });
  assert.equal(plan.status, 0, plan.stderr);
  const { pending } = JSON.parse(plan.stdout);
  assert.ok(pending.length >= 3);

  const compactAnswers = {
    recall: [{ name: "same_root_cause", probability: 0.95 }, { name: "match_grade", choice: "exact_match" }],
    precision: [{ name: "matches_baseline", probability: 0.95 }, { name: "concrete_defect", probability: 0.9 }, { name: "defect_value", score: 3 }],
    holistic: ["signal_to_noise", "actionability", "overall_quality"].map((name) => ({ name, score: 3 })),
  };
  for (const { batchType, chunkIndex, count, arguments: args } of pending) {
    fs.mkdirSync(path.dirname(args.outputFile), { recursive: true });
    fs.writeFileSync(args.outputFile, JSON.stringify({
      batchId: `synthetic_${batchType}_${chunkIndex}`,
      state: "completed",
      provider: "openai",
      count,
      succeeded: count,
      failed: 0,
      results: Array.from({ length: count }, (_, index) => ({ index, ok: true, answers: compactAnswers[batchType] })),
    }));
  }

  const record = spawnSync(process.execPath, [
    path.join(driversDir, "decision-file-batches.mjs"),
    "--scoring", scoringDir,
    "--record",
  ], { encoding: "utf8" });
  assert.equal(record.status, 0, record.stderr);

  const aggregate = spawnSync(process.execPath, [
    path.join(driversDir, "aggregate-eval-scores.mjs"),
    "--cohort", canaryFiles.cohort,
    "--results", path.join(outDir, "results"),
    "--scoring", scoringDir,
    "--out", outDir,
  ], { encoding: "utf8" });
  assert.equal(aggregate.status, 0, aggregate.stderr);
  assert.match(aggregate.stdout, /\[BLIND TEST COHORT\]/);
  assert.doesNotMatch(aggregate.stdout, /pr9001-codex|SYNTHETIC_CANARY/);
  assert.equal(fs.existsSync(path.join(outDir, "eval-matrix-findings-scored.csv")), false);

  const summary = JSON.parse(fs.readFileSync(path.join(outDir, "eval-matrix-summary.json"), "utf8"));
  assert.equal(summary.blind, true);
  assert.equal(Object.hasOwn(summary, "cases"), false);
  for (const arm of isolatedArms) {
    assert.equal(summary.aggregates.all[arm].addressedRecall.exactPct, 100);
  }
  // Union recall compares arms, so it needs two of them.
  if (isolatedArms.length > 1) assert.equal(summary.aggregates.all.unionRecall.unionPct, 100);
}, OS_ISOLATION_TIMEOUT_MS);
